/**
 * Книга .xls (BIFF8 в составном документе) для тестов чтения (`engine/XlsReader`): ExcelJS пишет только .xlsx.
 *
 * Пишет то, что читает программа: листы (и скрытые), общие строки (SST; `maxRecord` режет таблицу на продолжения
 * CONTINUE — строка рвётся посередине, а продолжение пишется узко, если остаток в Latin-1, — ширина меняется),
 * строки с форматированием (куски форматирования пропускаются читателем), числа (целые — RK, целые сотые — RK/100,
 * подряд в строке — MULRK, остальные — NUMBER), даты (NUMBER со своим форматом XF), логические (BOOLERR), формулы
 * с текстом (FORMULA + STRING). Маленький поток книги — в мини-потоке корня, большой — в секторах.
 * Для проверок ошибок: книга под паролем (FILEPASS) и поток «Book» (Excel 95).
 */

/** Значение ячейки: формула — с текстовым результатом. */
export type XlsValue = string | number | boolean | Date | { formula: string }

/** Лист: имя, скрыт ли и ячейки по адресам («H6» → значение). */
export interface XlsSheetSpec {
  name: string
  hidden?: boolean
  cells: Record<string, XlsValue>
}

/** Как писать: длина записи (продолжения SST), пароль, имя потока. */
export interface XlsOptions {
  maxRecord?: number
  encrypted?: boolean
  stream?: 'Workbook' | 'Book'
}

/** Формат даты (свой номер ≥ 164) и XF ячеек: 0 — общий, 1 — дата. */
const DATE_FORMAT = 164
const XF_DATE = 1
const DAY_MS = 864e5
const EPOCH = Date.UTC(1899, 11, 30)

/** Запись BIFF: тип, длина, данные. */
function record(type: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint16(0, type, true)
  dv.setUint16(2, data.length, true)
  out.set(data, 4)
  return out
}

/** Байты из чисел: `[значение, ширина]` — u8, u16, u32, f64 (8 — double). */
function bytes(...parts: Array<[number, 1 | 2 | 4 | 8] | Uint8Array>): Uint8Array {
  const chunks = parts.map((p) => {
    if (p instanceof Uint8Array) return p
    const [value, size] = p
    const b = new Uint8Array(size)
    const dv = new DataView(b.buffer)
    if (size === 1) dv.setUint8(0, value)
    else if (size === 2) dv.setUint16(0, value, true)
    else if (size === 4) dv.setUint32(0, value >>> 0, true)
    else dv.setFloat64(0, value, true)
    return b
  })
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) (out.set(c, at), (at += c.length))
  return out
}

/** Символы строки: узко (Latin-1) или широко (UTF-16LE). */
const wideOf = (text: string) => [...text].some((ch) => ch.charCodeAt(0) > 0xff)
function charBytes(text: string, wide: boolean): Uint8Array {
  const out = new Uint8Array(text.length * (wide ? 2 : 1))
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (wide) (out[i * 2] = code & 0xff), (out[i * 2 + 1] = code >> 8)
    else out[i] = code
  }
  return out
}

/** Строка Unicode BIFF8 целиком (для FORMAT, LABEL, STRING; у BOUNDSHEET — короткая). */
const xlString = (text: string, short = false) => bytes([text.length, short ? 1 : 2], [wideOf(text) ? 1 : 0, 1], charBytes(text, wideOf(text)))

/**
 * Таблица общих строк с продолжениями: заголовок строки (длина, флаги, число кусков форматирования) не рвётся;
 * символы рвутся, и продолжение начинается с байта ширины остатка; куски форматирования (у строк с переносом —
 * один) рвутся как есть.
 */
function sstRecords(strings: readonly string[], maxRecord: number): Uint8Array[] {
  const parts: number[][] = [[]]
  const room = () => maxRecord - parts.at(-1)!.length
  const push = (...b: number[]) => {
    for (const x of b) {
      if (room() <= 0) parts.push([])
      parts.at(-1)!.push(x)
    }
  }
  push(...bytes([strings.length, 4], [strings.length, 4]))
  for (const text of strings) {
    const rich = text.includes('\n')
    const header = [...bytes([text.length, 2], [(wideOf(text) ? 1 : 0) | (rich ? 0x08 : 0), 1]), ...(rich ? bytes([1, 2]) : [])]
    if (room() < header.length + 2) parts.push([])
    parts.at(-1)!.push(...header)
    let wide = wideOf(text)
    for (let i = 0; i < text.length; i++) {
      const size = wide ? 2 : 1
      if (room() < size) {
        // символы — в следующей записи: её первый байт — ширина остатка
        wide = wideOf(text.slice(i))
        parts.push([wide ? 1 : 0])
      }
      parts.at(-1)!.push(...charBytes(text[i]!, wide))
    }
    if (rich) push(...bytes([0, 2], [0, 2]))
  }
  return parts.map((p, i) => record(i === 0 ? 0x00fc : 0x003c, new Uint8Array(p)))
}

/** «H6» → строка и колонка с 0. */
function address(ref: string): [number, number] {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!
  return [Number(m[2]) - 1, [...m[1]!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1]
}

/** Число RK или `null`: целое в 30 битах, целые сотые — с делением на 100. */
function rkOf(n: number): number | null {
  const fits = (x: number) => Number.isInteger(x) && x >= -(2 ** 29) && x < 2 ** 29
  if (fits(n)) return ((n << 2) | 2) >>> 0
  if (fits(n * 100) && (n * 100) / 100 === n) return (((n * 100) << 2) | 3) >>> 0
  return null
}

/** Поток книги BIFF8. */
function workbookStream(sheets: readonly XlsSheetSpec[], options: XlsOptions): Uint8Array {
  const strings: string[] = []
  const sst = (text: string) => {
    const i = strings.indexOf(text)
    return i >= 0 ? i : strings.push(text) - 1
  }
  const bodies = sheets.map((sheet) => {
    const recs: Uint8Array[] = [record(0x0809, bytes([0x0600, 2], [0x0010, 2], [0, 4], [0, 4], [0, 4]))]
    const byRow = new Map<number, Array<[number, XlsValue]>>()
    for (const [ref, value] of Object.entries(sheet.cells)) {
      const [r, c] = address(ref)
      byRow.set(r, [...(byRow.get(r) ?? []), [c, value]])
    }
    for (const [r, cells] of [...byRow].sort((a, b) => a[0] - b[0])) {
      cells.sort((a, b) => a[0] - b[0])
      for (let i = 0; i < cells.length; i++) {
        const [c, value] = cells[i]!
        if (typeof value === 'number' && rkOf(value) !== null) {
          // подряд идущие числа RK — одной записью MULRK
          let j = i
          while (j + 1 < cells.length && cells[j + 1]![0] === cells[j]![0] + 1 && typeof cells[j + 1]![1] === 'number' && rkOf(cells[j + 1]![1] as number) !== null) j++
          if (j > i) {
            const run = cells.slice(i, j + 1).map(([, v]) => bytes([0, 2], [rkOf(v as number)!, 4]))
            recs.push(record(0x00bd, bytes([r, 2], [c, 2], ...run, [cells[j]![0], 2])))
            i = j
          } else recs.push(record(0x027e, bytes([r, 2], [c, 2], [0, 2], [rkOf(value)!, 4])))
        } else if (typeof value === 'number') recs.push(record(0x0203, bytes([r, 2], [c, 2], [0, 2], [value, 8])))
        else if (value instanceof Date) recs.push(record(0x0203, bytes([r, 2], [c, 2], [XF_DATE, 2], [(value.getTime() - EPOCH) / DAY_MS, 8])))
        else if (typeof value === 'boolean') recs.push(record(0x0205, bytes([r, 2], [c, 2], [0, 2], [value ? 1 : 0, 1], [0, 1])))
        else if (typeof value === 'string') recs.push(record(0x00fd, bytes([r, 2], [c, 2], [0, 2], [sst(value), 4])))
        else {
          // формула с текстом: результат 0xFFFF с типом 0, сам текст — в STRING
          recs.push(record(0x0006, bytes([r, 2], [c, 2], [0, 2], [0, 1], [0, 1], [0, 4], [0xffff, 2], [0, 2], [0, 4], [0, 2])))
          recs.push(record(0x0207, xlString(value.formula)))
        }
      }
    }
    recs.push(record(0x000a, new Uint8Array()))
    return concat(recs)
  })
  const globals = (offsets: readonly number[]) =>
    concat([
      record(0x0809, bytes([0x0600, 2], [0x0005, 2], [0, 4], [0, 4], [0, 4])),
      ...(options.encrypted ? [record(0x002f, bytes([0, 2]))] : []),
      record(0x0022, bytes([0, 2])),
      record(0x041e, bytes([DATE_FORMAT, 2], xlString('dd.mm.yyyy'))),
      record(0x00e0, bytes([0, 2], [0, 2], new Uint8Array(16))),
      record(0x00e0, bytes([0, 2], [DATE_FORMAT, 2], new Uint8Array(16))),
      ...sheets.map((s, i) => record(0x0085, bytes([offsets[i] ?? 0, 4], [s.hidden ? 1 : 0, 1], [0, 1], xlString(s.name, true)))),
      ...sstRecords(strings, options.maxRecord ?? 8224),
      record(0x000a, new Uint8Array()),
    ])
  const size = globals([]).length
  const offsets = bodies.map((_, i) => size + bodies.slice(0, i).reduce((n, b) => n + b.length, 0))
  return concat([globals(offsets), ...bodies])
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) (out.set(p, at), (at += p.length))
  return out
}

/** Составной документ с одним потоком: маленький (< 4096 байт) — в мини-потоке корня, большой — в секторах. */
function compoundFile(name: string, stream: Uint8Array): Uint8Array {
  const SECTOR = 512
  const MINI = 64
  const END = 0xfffffffe
  const FREE = 0xffffffff
  const mini = stream.length < 4096
  const miniSectors = mini ? Math.ceil(stream.length / MINI) : 0
  const dataSectors = Math.ceil((mini ? miniSectors * MINI : stream.length) / SECTOR)
  const miniFatSectors = mini ? Math.ceil((miniSectors * 4) / SECTOR) : 0
  let fatSectors = 1
  while (fatSectors * (SECTOR / 4) < fatSectors + 1 + miniFatSectors + dataSectors) fatSectors++
  // сектора по порядку: FAT, каталог, мини-FAT, данные (поток или мини-поток)
  const dirStart = fatSectors
  const miniFatStart = dirStart + 1
  const dataStart = miniFatStart + miniFatSectors
  const total = dataStart + dataSectors
  const fat = new Uint32Array(fatSectors * (SECTOR / 4)).fill(FREE)
  for (let s = 0; s < fatSectors; s++) fat[s] = 0xfffffffd
  const chain = (table: Uint32Array, start: number, count: number) => {
    for (let i = 0; i < count; i++) table[start + i] = i === count - 1 ? END : start + i + 1
  }
  chain(fat, dirStart, 1)
  chain(fat, miniFatStart, miniFatSectors)
  chain(fat, dataStart, dataSectors)
  const out = new Uint8Array(SECTOR * (total + 1))
  const dv = new DataView(out.buffer)
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  dv.setUint16(0x18, 0x3e, true)
  dv.setUint16(0x1a, 3, true)
  dv.setUint16(0x1c, 0xfffe, true)
  dv.setUint16(0x1e, 9, true)
  dv.setUint16(0x20, 6, true)
  dv.setUint32(0x2c, fatSectors, true)
  dv.setUint32(0x30, dirStart, true)
  dv.setUint32(0x38, 4096, true)
  dv.setUint32(0x3c, mini ? miniFatStart : END, true)
  dv.setUint32(0x40, miniFatSectors, true)
  dv.setUint32(0x44, END, true)
  dv.setUint32(0x48, 0, true)
  for (let i = 0; i < 109; i++) dv.setUint32(0x4c + i * 4, i < fatSectors ? i : FREE, true)
  const at = (s: number) => (s + 1) * SECTOR
  fat.forEach((v, i) => dv.setUint32(at(0) + i * 4, v, true))
  // каталог: корень (его поток — мини-поток), поток книги, пустые записи
  const entry = (i: number, entryName: string, type: number, start: number, size: number, child: number) => {
    const o = at(dirStart) + i * 128
    for (let k = 0; k < entryName.length; k++) dv.setUint16(o + k * 2, entryName.charCodeAt(k), true)
    dv.setUint16(o + 0x40, entryName ? (entryName.length + 1) * 2 : 0, true)
    out[o + 0x42] = type
    out[o + 0x43] = 1
    dv.setUint32(o + 0x44, FREE, true)
    dv.setUint32(o + 0x48, FREE, true)
    dv.setUint32(o + 0x4c, child, true)
    dv.setUint32(o + 0x74, start, true)
    dv.setUint32(o + 0x78, size, true)
  }
  entry(0, 'Root Entry', 5, mini ? dataStart : END, mini ? miniSectors * MINI : 0, 1)
  entry(1, name, 2, mini ? 0 : dataStart, stream.length, FREE)
  entry(2, '', 0, FREE, 0, FREE)
  entry(3, '', 0, FREE, 0, FREE)
  if (mini) {
    const miniFat = new Uint32Array(miniFatSectors * (SECTOR / 4)).fill(FREE)
    chain(miniFat, 0, miniSectors)
    miniFat.forEach((v, i) => dv.setUint32(at(miniFatStart) + i * 4, v, true))
  }
  out.set(stream, at(dataStart))
  return out
}

/** Книга .xls из листов. */
export function xlsBytes(sheets: readonly XlsSheetSpec[], options: XlsOptions = {}): Uint8Array {
  return compoundFile(options.stream ?? 'Workbook', workbookStream(sheets, options))
}
