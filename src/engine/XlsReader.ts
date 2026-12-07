/**
 * Чтение книги Excel 97–2003 (.xls, BIFF8) — только значения ячеек, без стилей и формул: ExcelJS читает лишь .xlsx.
 *
 * Файл — составной документ (Compound File Binary, CFB): сектора, таблица их цепочек (FAT, у маленьких потоков —
 * мини-FAT внутри потока корня) и каталог потоков. Книга — поток «Workbook»: записи BIFF8 (тип, длина, данные).
 * Из глобальной части берутся листы (BOUNDSHEET), общие строки (SST, длинная таблица продолжается записями
 * CONTINUE — строка может разорваться посередине, и продолжение начинается с байта своей ширины символов), форматы
 * (XF → FORMAT, DATEMODE): число с форматом даты — дата (UTC, как у ExcelJS). Из листа — ячейки: LABELSST, LABEL,
 * RSTRING, NUMBER, RK, MULRK, FORMULA (её результат; текст — в следующей записи STRING), BOOLERR.
 *
 * Книга под паролем (FILEPASS) и книга старше Excel 97 (BIFF5, поток «Book») не читаются — ошибка с причиной.
 */
import { message, MessageError } from '@/shared/messages'
import type { Scalar } from './Cells'

/** Лист книги: строка → колонка → значение (номера — с 1, как в Excel). */
export interface XlsSheet {
  name: string
  hidden: boolean
  rows: Map<number, Map<number, Scalar>>
  /** Последняя строка со значением (0 — лист пуст). */
  rowCount: number
}

/** Подпись составного документа. */
const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
/** Конец цепочки секторов и служебные отметки FAT: всё, что не меньше, — не номер сектора. */
const MAX_SECTOR = 0xfffffffa
const END_OF_CHAIN = 0xfffffffe
/** Ссылок на сектора FAT в заголовке (остальные — в секторах DIFAT). */
const HEADER_DIFAT = 109
/** Запись каталога, байт. */
const DIR_ENTRY = 128
/** Типы записей каталога: поток и корень. */
const STREAM = 2
const ROOT = 5

/** Записи BIFF8. */
const R = {
  bof: 0x0809,
  eof: 0x000a,
  filePass: 0x002f,
  dateMode: 0x0022,
  format: 0x041e,
  xf: 0x00e0,
  boundSheet: 0x0085,
  sst: 0x00fc,
  continue: 0x003c,
  labelSst: 0x00fd,
  label: 0x0204,
  rString: 0x00d6,
  number: 0x0203,
  rk: 0x027e,
  mulRk: 0x00bd,
  formula: 0x0006,
  string: 0x0207,
  boolErr: 0x0205,
} as const

/** Версия BIFF8 в BOF. */
const BIFF8 = 0x0600
/** Тип части книги в BOF: глобальная часть, лист. */
const GLOBALS = 0x0005
/** Тип листа в BOUNDSHEET: обычный лист (диаграммы и макросы не читаются). */
const WORKSHEET = 0

/** Встроенные форматы дат и времени (номер формата XF). */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])
/** Полночь 30.12.1899 и 01.01.1904 (UTC) — начала отсчёта дат Excel; мс в сутках. */
const EPOCH_1900 = Date.UTC(1899, 11, 30)
const EPOCH_1904 = Date.UTC(1904, 0, 1)
const DAY_MS = 864e5

/** Книга .xls ли это (составной документ): по первым байтам, не по расширению. */
export const isXls = (bytes: Uint8Array): boolean => bytes.length >= 512 && CFB_SIGNATURE.every((b, i) => bytes[i] === b)

/** Испорченный файл: ошибка с причиной для журнала. */
const corrupt = (): MessageError => new MessageError(message('xls.corrupt'))

/** Чтение чисел little-endian из куска байтов. */
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/**
 * Поток составного документа по имени (первое найденное из `names`, без регистра) или `null`.
 * @throws {MessageError} `xls.corrupt` — структура документа не сходится (обрыв цепочки, сектор за концом файла).
 */
export function cfbStream(bytes: Uint8Array, names: readonly string[]): Uint8Array | null {
  const v = view(bytes)
  const u32 = (o: number) => v.getUint32(o, true)
  const sectorSize = 2 ** v.getUint16(0x1e, true)
  const miniSize = 2 ** v.getUint16(0x20, true)
  const perSector = sectorSize / 4
  // сектор за концом файла — испорченный файл; последний бывает обрезан — берётся, что есть
  const sectorAt = (s: number) => {
    const from = (s + 1) * sectorSize
    if (s >= MAX_SECTOR || from >= bytes.length) throw corrupt()
    return bytes.subarray(from, Math.min(from + sectorSize, bytes.length))
  }
  // сектора FAT: первые — в заголовке, остальные — в цепочке секторов DIFAT (последнее слово — следующий)
  const fatCount = u32(0x2c)
  const fatSectors: number[] = []
  for (let i = 0; i < HEADER_DIFAT && fatSectors.length < fatCount; i++) fatSectors.push(u32(0x4c + i * 4))
  for (let s = u32(0x44), n = u32(0x48); n > 0 && s < MAX_SECTOR; n--) {
    const dv = view(sectorAt(s))
    for (let i = 0; i < perSector - 1 && fatSectors.length < fatCount; i++) fatSectors.push(dv.getUint32(i * 4, true))
    s = dv.getUint32((perSector - 1) * 4, true)
  }
  const table = (sectors: readonly number[], read: (s: number) => Uint8Array): Uint32Array => {
    const out = new Uint32Array(sectors.length * perSector)
    sectors.forEach((s, k) => {
      const dv = view(read(s))
      for (let i = 0; i < dv.byteLength / 4; i++) out[k * perSector + i] = dv.getUint32(i * 4, true)
    })
    return out
  }
  const fat = table(fatSectors, sectorAt)
  /** Цепочка секторов от `start` по таблице `next`; петля или обрыв — испорченный файл. */
  const chain = (start: number, next: Uint32Array): number[] => {
    const out: number[] = []
    for (let s = start; s !== END_OF_CHAIN; s = next[s]!) {
      if (s >= next.length || out.length > next.length) throw corrupt()
      out.push(s)
    }
    return out
  }
  const join = (parts: readonly Uint8Array[], size: number): Uint8Array => {
    const out = new Uint8Array(size)
    let at = 0
    for (const part of parts) {
      if (at >= size) break
      out.set(part.subarray(0, size - at), at)
      at += part.length
    }
    if (at < size) throw corrupt()
    return out
  }
  const dirChain = chain(u32(0x30), fat)
  const dir = join(dirChain.map(sectorAt), dirChain.length * sectorSize)
  const entries = Array.from({ length: dir.length / DIR_ENTRY }, (_, i) => {
    const e = dir.subarray(i * DIR_ENTRY, (i + 1) * DIR_ENTRY)
    const dv = view(e)
    const nameBytes = Math.max(0, Math.min(64, dv.getUint16(0x40, true)) - 2)
    return { name: new TextDecoder('utf-16le').decode(e.subarray(0, nameBytes)), type: e[0x42]!, start: dv.getUint32(0x74, true), size: dv.getUint32(0x78, true) }
  })
  const root = entries[0]
  if (!root || root.type !== ROOT) throw corrupt()
  const wanted = names.map((n) => n.toLowerCase())
  const entry = wanted.map((n) => entries.find((e) => e.type === STREAM && e.name.toLowerCase() === n)).find(Boolean)
  if (!entry) return null
  // маленькие потоки — в мини-потоке корня (сектора по `miniSize`, своя таблица цепочек)
  if (entry.size < u32(0x38)) {
    const miniStream = join(chain(root.start, fat).map(sectorAt), root.size)
    const miniFat = table(u32(0x3c) < MAX_SECTOR ? chain(u32(0x3c), fat) : [], sectorAt)
    const miniAt = (s: number) => {
      if ((s + 1) * miniSize > miniStream.length) throw corrupt()
      return miniStream.subarray(s * miniSize, (s + 1) * miniSize)
    }
    return join(chain(entry.start, miniFat).map(miniAt), entry.size)
  }
  return join(chain(entry.start, fat).map(sectorAt), entry.size)
}

/** Запись BIFF: тип, данные и продолжения (CONTINUE сразу за ней). */
interface BiffRecord {
  type: number
  data: Uint8Array
  more: Uint8Array[]
  /** Смещение записи в потоке (BOUNDSHEET ссылается на BOF листа по нему). */
  offset: number
}

/** Записи потока книги по порядку; CONTINUE присоединяются к предыдущей записи. */
function records(stream: Uint8Array): BiffRecord[] {
  const v = view(stream)
  const out: BiffRecord[] = []
  for (let at = 0; at + 4 <= stream.length; ) {
    const type = v.getUint16(at, true)
    const size = v.getUint16(at + 2, true)
    const data = stream.subarray(at + 4, Math.min(at + 4 + size, stream.length))
    if (type === R.continue && out.length) out.at(-1)!.more.push(data)
    else out.push({ type, data, more: [], offset: at })
    at += 4 + size
  }
  return out
}

/**
 * Данные записи с продолжениями — по порядку. Числа читаются через границу как есть, а символы строки на границе
 * продолжения меняют ширину: продолжение начинается с байта флагов (младший бит — по два байта на символ).
 */
class Pieces {
  private readonly parts: readonly Uint8Array[]
  private part = 0
  private at = 0

  constructor(parts: readonly Uint8Array[], at = 0) {
    this.parts = parts
    this.at = at
  }

  /** Следующий байт (через границу продолжения — без байта флагов). */
  byte(): number {
    while (this.at >= (this.parts[this.part]?.length ?? 0)) {
      if (++this.part >= this.parts.length) throw corrupt()
      this.at = 0
    }
    return this.parts[this.part]![this.at++]!
  }

  u16(): number {
    return this.byte() | (this.byte() << 8)
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0
  }

  skip(n: number): void {
    for (let i = 0; i < n; i++) this.byte()
  }

  /** `count` символов; `wide` — по два байта (UTF-16LE), иначе по одному (младший байт UTF-16). */
  chars(count: number, wide: boolean): string {
    let out = ''
    for (let got = 0; ; ) {
      const part = this.parts[this.part]!
      const avail = wide ? (part.length - this.at) >> 1 : part.length - this.at
      const n = Math.min(Math.max(avail, 0), count - got)
      const slice = part.subarray(this.at, this.at + n * (wide ? 2 : 1))
      out += wide ? new TextDecoder('utf-16le').decode(slice) : latin1(slice)
      this.at += slice.length
      got += n
      if (got === count) return out
      // строка продолжается в следующей записи — с байтом своей ширины
      if (++this.part >= this.parts.length) throw corrupt()
      this.at = 0
      wide = (this.byte() & 1) === 1
    }
  }

  /**
   * Строка Unicode BIFF8 (XLUnicodeString / XLUnicodeRichExtendedString): длина `u16` (или `u8` у `short`),
   * флаги, число кусков форматирования и размер фонетики, символы; форматирование и фонетика пропускаются.
   */
  string(short = false): string {
    const count = short ? this.byte() : this.u16()
    const flags = this.byte()
    const runs = flags & 0x08 ? this.u16() : 0
    const ext = flags & 0x04 ? this.u32() : 0
    const text = this.chars(count, (flags & 1) === 1)
    this.skip(runs * 4 + ext)
    return text
  }
}

/** Байты как символы с кодами 0–255 (сжатая строка BIFF8 — UTF-16 без старшего байта). */
function latin1(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return out
}

/** Число RK: целое или старшие 30 бит double, у обоих — возможно делённое на 100. */
function rkNumber(rk: number): number {
  let n: number
  if (rk & 2) n = (rk | 0) >> 2
  else {
    const dv = new DataView(new ArrayBuffer(8))
    dv.setUint32(4, rk & 0xfffffffc, true)
    n = dv.getFloat64(0, true)
  }
  return rk & 1 ? n / 100 : n
}

/** Формат даты ли это: встроенный номер или свой формат с днями, месяцами, годами, часами (не в кавычках и скобках). */
function isDateFormat(id: number, formats: ReadonlyMap<number, string>): boolean {
  if (DATE_FORMATS.has(id)) return true
  const code = formats.get(id)
  if (!code) return false
  return /[dmyhs]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]|General/gi, ''))
}

/**
 * Листы книги .xls по порядку (без диаграмм и макросов).
 * @param maxRows Сколько первых строк читать (проверка шапки в «Хранилище»); по умолчанию — все.
 * @throws {MessageError} `xls.corrupt`, `xls.encrypted`, `xls.old`.
 */
export function readXls(bytes: Uint8Array, maxRows = Infinity): XlsSheet[] {
  if (!isXls(bytes)) throw corrupt()
  const stream = cfbStream(bytes, ['Workbook'])
  if (!stream) throw new MessageError(message(cfbStream(bytes, ['Book']) ? 'xls.old' : 'xls.corrupt'))
  const all = records(stream)
  const byOffset = new Map(all.map((r, i) => [r.offset, i]))
  const first = all[0]
  if (first?.type !== R.bof || view(first.data).getUint16(2, true) !== GLOBALS) throw corrupt()
  if (view(first.data).getUint16(0, true) !== BIFF8) throw new MessageError(message('xls.old'))

  // глобальная часть: листы, общие строки, форматы
  let date1904 = false
  const formats = new Map<number, string>()
  const xfFormats: number[] = []
  const sheets: Array<{ name: string; hidden: boolean; offset: number }> = []
  let sst: string[] = []
  for (const r of all) {
    if (r.type === R.eof) break
    const dv = view(r.data)
    if (r.type === R.filePass) throw new MessageError(message('xls.encrypted'))
    else if (r.type === R.dateMode) date1904 = dv.getUint16(0, true) === 1
    else if (r.type === R.format) formats.set(dv.getUint16(0, true), new Pieces([r.data, ...r.more], 2).string())
    else if (r.type === R.xf) xfFormats.push(dv.getUint16(2, true))
    else if (r.type === R.boundSheet && r.data[5] === WORKSHEET) sheets.push({ offset: dv.getUint32(0, true), hidden: (r.data[4]! & 3) !== 0, name: new Pieces([r.data], 6).string(true) })
    else if (r.type === R.sst) {
      const unique = dv.getUint32(4, true)
      const pieces = new Pieces([r.data, ...r.more], 8)
      sst = Array.from({ length: unique }, () => pieces.string())
    }
  }

  /** Значение числа с форматом ячейки: формат даты — дата. */
  const number = (n: number, xf: number): Scalar => {
    if (!isDateFormat(xfFormats[xf] ?? 0, formats)) return n
    return new Date((date1904 ? EPOCH_1904 : EPOCH_1900) + Math.round(n * DAY_MS / 1000) * 1000)
  }

  return sheets.map(({ name, hidden, offset }) => {
    const rows = new Map<number, Map<number, Scalar>>()
    let rowCount = 0
    const put = (row: number, column: number, value: Scalar) => {
      if (value === null || value === '' || row >= maxRows) return
      const cells = rows.get(row + 1) ?? new Map<number, Scalar>()
      cells.set(column + 1, value)
      rows.set(row + 1, cells)
      rowCount = Math.max(rowCount, row + 1)
    }
    const start = byOffset.get(offset)
    if (start === undefined || all[start]!.type !== R.bof) throw corrupt()
    // лист — от своего BOF до парного EOF (у встроенных диаграмм свои BOF…EOF внутри)
    let depth = 0
    let pending: { row: number; column: number } | null = null
    for (let i = start; i < all.length; i++) {
      const r = all[i]!
      if (r.type === R.bof) depth++
      else if (r.type === R.eof && --depth === 0) break
      if (depth !== 1) continue
      // текст результата формулы — следующей записью STRING
      if (r.type === R.string) {
        if (pending) put(pending.row, pending.column, new Pieces([r.data, ...r.more]).string())
        pending = null
        continue
      }
      if (r.data.length < 6) continue
      const dv = view(r.data)
      const row = dv.getUint16(0, true)
      const column = dv.getUint16(2, true)
      const xf = dv.getUint16(4, true)
      switch (r.type) {
        case R.labelSst:
          put(row, column, sst[dv.getUint32(6, true)] ?? null)
          break
        case R.label:
        case R.rString:
          put(row, column, new Pieces([r.data, ...r.more], 6).string())
          break
        case R.number:
          put(row, column, number(dv.getFloat64(6, true), xf))
          break
        case R.rk:
          put(row, column, number(rkNumber(dv.getUint32(6, true)), xf))
          break
        case R.mulRk:
          for (let at = 4, c = column; at + 6 <= r.data.length - 2; at += 6, c++) put(row, c, number(rkNumber(dv.getUint32(at + 2, true)), dv.getUint16(at, true)))
          break
        case R.boolErr:
          if (r.data[7] === 0) put(row, column, r.data[6] === 1)
          break
        case R.formula:
          // результат: число или (0xFFFF в старших байтах) текст в следующей STRING, логическое, ошибка, пусто
          if (dv.getUint16(12, true) !== 0xffff) put(row, column, number(dv.getFloat64(6, true), xf))
          else if (r.data[6] === 0) pending = { row, column }
          else if (r.data[6] === 1) put(row, column, r.data[8] === 1)
          break
      }
    }
    return { name, hidden, rows, rowCount }
  })
}
