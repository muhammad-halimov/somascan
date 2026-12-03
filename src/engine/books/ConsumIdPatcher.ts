/**
 * Запись ID в колонку «ID sync» листа Consum прямой правкой XML внутри .xlsx.
 *
 * Consum — рабочая таблица операторов с формулами и внешними связями; пересохранение через ExcelJS могло бы их
 * испортить. Поэтому меняется только XML одного листа (ячейки колонки ID, её объединение и видимость) и
 * добавляются новые стили в styles.xml — всё остальное остаётся байт-в-байт.
 *
 * Колонка оформляется как часть таблицы, по шагам:
 *   1. шапка — стилем «TOTAL/ELEMENT» (образец), объединена так же; строки под шапкой — как у образца;
 *   2. ID — в пустые ячейки строк Consum;
 *   3. рамки — ячейки с ID единым стилем (самым частым среди уже заполненных), пустые строки таблицы тоже в рамке;
 *   4. границы листа и скрытая колонка.
 *
 * РИСК: правка XML регулярными выражениями рассчитана на файлы, сохранённые Excel / ONLYOFFICE
 * (атрибут `r` у каждой ячейки и строки). Файл без них может не найти строки — такие ID попадают в `skipped`.
 */
import fs from 'node:fs'
import JSZip from 'jszip'
import { message, MessageError } from '@/shared/messages'
import { columnLetters, columnNumber } from '../Cells'
import { escapeXml, unescapeXml, xmlAttr } from '../xml'
import { DATA_START_ROW, ID_HEADER_RED, ID_HEADER_ROWS, ID_HEADER_TITLE, type IdColumnLook } from './ConsumBook'

/** Экранирование текста для XML. */
const esc = (s: unknown) => escapeXml(String(s))

/**
 * Путь к XML листа по его имени (workbook.xml → связь → файл листа).
 * @throws {MessageError} Листа нет в книге.
 */
async function sheetPath(zip: JSZip, sheetName: string): Promise<string> {
  const wbXml = await zip.file('xl/workbook.xml')!.async('string')
  const tag = [...wbXml.matchAll(/<sheet\b[^>]*>/g)].map((x) => x[0]).find((t) => unescapeXml(xmlAttr(t, 'name') ?? '') === sheetName)
  const rid = tag ? xmlAttr(tag, 'r:id') : null
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  const rel = rid ? [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((x) => x[0]).find((t) => xmlAttr(t, 'Id') === rid) : undefined
  const target = rel ? xmlAttr(rel, 'Target') : null
  if (!target) throw new MessageError(message('error.noConsumSheet', { sheet: sheetName }))
  return target.startsWith('/') ? target.slice(1) : `xl/${target}`
}

/** Новый стиль ячейки для styles.xml. */
interface StyleSpec {
  bold?: boolean
  size?: number
  color?: string
  fill?: string
  border: 'thin' | 'medium'
  wrap?: boolean
  h?: 'left' | 'center'
}

/** Стиль шапки, если у образца его нет: белый жирный на красном. */
const HEADER_STYLE: StyleSpec = { bold: true, color: 'FFFFFFFF', fill: ID_HEADER_RED, border: 'medium', wrap: true }
/** Стиль строки под шапкой, если образца нет: тонкая рамка. */
const PLAIN_STYLE: StyleSpec = { border: 'thin' }
/** Стиль ячейки ID, если в колонке ещё нет заполненных: голубая заливка, текст слева. */
const ID_STYLE: StyleSpec = { fill: 'FFDDFFFF', border: 'thin', h: 'left' }

/**
 * Добавляет в styles.xml шрифты, заливки, рамки и форматы ячеек; возвращает атрибуты ` s="N"` новых форматов.
 * @throws {MessageError} В styles.xml нет нужного раздела.
 */
async function addStyles(zip: JSZip, specs: StyleSpec[]): Promise<string[]> {
  let st = await zip.file('xl/styles.xml')!.async('string')
  const grow = (tag: string, item: string) => {
    const m = new RegExp(`<${tag}( [^>]*?)?count="(\\d+)"([^>]*)>`).exec(st)
    if (!m) throw new MessageError(message('error.consumStyles', { tag }))
    const n = Number(m[2])
    st = st.replace(m[0], `<${tag}${m[1] ?? ''}count="${n + 1}"${m[3]}>`).replace(`</${tag}>`, item + `</${tag}>`)
    return n
  }
  const out: string[] = []
  for (const sp of specs) {
    const font = grow('fonts', `<font>${sp.bold ? '<b/>' : ''}<sz val="${sp.size ?? 10}"/><color rgb="${sp.color ?? 'FF000000'}"/><name val="Arial"/><family val="2"/></font>`)
    const fill = sp.fill ? grow('fills', `<fill><patternFill patternType="solid"><fgColor rgb="${sp.fill}"/><bgColor indexed="64"/></patternFill></fill>`) : 0
    const b = '<color rgb="FF000000"/>'
    const side = (n: string) => `<${n} style="${sp.border}">${b}</${n}>`
    const border = grow('borders', `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border>`)
    const xf = grow('cellXfs', `<xf numFmtId="0" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${sp.h ?? 'center'}" vertical="center"${sp.wrap ? ' wrapText="1"' : ''}/></xf>`)
    out.push(` s="${xf}"`)
  }
  zip.file('xl/styles.xml', st)
  return out
}

/** Атрибут стиля ` s="N"` из атрибутов ячейки или пусто. */
const styleAttr = (attrs: string) => (attrs.match(/\ss="\d+"/) ?? [''])[0]!

/** Есть ли в ячейке значение (формула, число или текст). */
const hasValue = (inner: string | undefined) => !!inner && (/<f[ >/]/.test(inner) || /<v>[^<]+<\/v>/.test(inner) || /<t[^>]*>[^<]+<\/t>/.test(inner))

/** Ячейка `letters``r` в XML: атрибуты, хвост (`/>` или содержимое с `</c>`), содержимое. */
const cellRe = (letters: string, r: number) => new RegExp(`<c r="${letters}${r}"([^>]*?)(/>|>([\\s\\S]*?)</c>)`)

/** Как прошла правка одной ячейки. */
type UpsertStatus = 'norow' | 'noop' | 'styled' | 'written' | 'skipped'

/** XML листа и правки в нём: ячейки колонки ID, объединения, границы листа, видимость колонки. */
class ColumnXml {
  private xml: string
  private readonly original: string
  /** Номер и буквы колонки ID. */
  private readonly col: number
  private readonly letters: string

  constructor(xml: string, col: number) {
    this.xml = xml
    this.original = xml
    this.col = col
    this.letters = columnLetters(col)
  }

  /** XML листа сейчас. */
  get text(): string {
    return this.xml
  }

  /** Изменился ли XML. */
  get changed(): boolean {
    return this.xml !== this.original
  }

  /** Атрибут стиля ячейки другой колонки (` s="N"` или пусто); ячейки нет — `null`. */
  styleAt(letters: string, r: number): string | null {
    const m = cellRe(letters, r).exec(this.xml)
    return m ? styleAttr(m[1]!) : null
  }

  /** Самый частый стиль среди заполненных ячеек колонки ID в строках таблицы; таких нет — пусто. */
  commonValueStyle(): string {
    const counts = new Map<string, number>()
    for (const m of this.xml.matchAll(new RegExp(`<c r="${this.letters}(\\d+)"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`, 'g'))) {
      if (Number(m[1]) >= DATA_START_ROW && hasValue(m[3])) {
        const sa = styleAttr(m[2]!)
        if (sa) counts.set(sa, (counts.get(sa) ?? 0) + 1)
      }
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  }

  /** Вписывает значение в ячейку строки `r`, только если она пуста (занятая — `skipped`). */
  write(r: number, value: string, s: string): UpsertStatus {
    return this.upsert(r, value, s, false)
  }

  /** Вписывает значение поверх того, что было; пустое значение очищает ячейку. */
  overwrite(r: number, value: string, s: string): void {
    this.upsert(r, value, s, true)
  }

  /** Оформляет ячейку строки `r` стилем, не трогая значения. */
  style(r: number, s: string): void {
    this.upsert(r, null, s, false)
  }

  /** Снимает объединение `ref`. @returns Было ли оно. */
  removeMerge(ref: string): boolean {
    const tag = `<mergeCell ref="${ref}"/>`
    if (!this.xml.includes(tag)) return false
    this.xml = this.xml.replace(tag, '').replace(/<mergeCells count="(\d+)">/, (_m, n: string) => `<mergeCells count="${Number(n) - 1}">`)
    return true
  }

  /** Объединяет ячейки колонки ID в строках `top`…`bottom`, если они ещё не объединены. */
  ensureMerge(top: number, bottom: number): void {
    const ref = `${this.letters}${top}:${this.letters}${bottom}`
    if (new RegExp(`<mergeCell ref="${ref}"`).test(this.xml)) return
    if (/<mergeCells count="\d+">/.test(this.xml)) this.xml = this.xml.replace(/<mergeCells count="(\d+)">/, (_m, n: string) => `<mergeCells count="${Number(n) + 1}"><mergeCell ref="${ref}"/>`)
    else this.xml = this.xml.replace('</sheetData>', `</sheetData><mergeCells count="1"><mergeCell ref="${ref}"/></mergeCells>`)
  }

  /** Все заполненные ячейки колонки ID в строках таблицы — стилем `s`. */
  restyleValues(s: string): void {
    const L = this.letters
    this.xml = this.xml.replace(new RegExp(`<c r="${L}(\\d+)"([^>]*?)(/>|>([\\s\\S]*?)</c>)`, 'g'), (m, r: string, attrs: string, rest: string, inner: string | undefined) =>
      Number(r) >= DATA_START_ROW && hasValue(inner) && styleAttr(attrs) !== s ? `<c r="${L}${r}"${attrs.replace(/\ss="\d+"/, '')}${s}${rest}` : m)
  }

  /** Границы листа (`dimension`) — до колонки ID включительно. */
  extendDimension(): void {
    this.xml = this.xml.replace(/<dimension ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/, (_m0, a: string, b: string, c: string, d: string) =>
      `<dimension ref="${a}${b}:${columnLetters(Math.max(columnNumber(c), this.col))}${d}"/>`)
  }

  /** Скрывает колонку ID в `<cols>`: делит диапазон, если колонка в нём, или добавляет свою запись. */
  hideColumn(): void {
    const col = this.col
    const hidCol = `<col min="${col}" max="${col}" width="11" hidden="1" customWidth="1"/>`
    const colsM = /<cols>([\s\S]*?)<\/cols>/.exec(this.xml)
    if (!colsM) {
      this.xml = this.xml.replace('<sheetData', `<cols>${hidCol}</cols><sheetData`)
      return
    }
    const out: string[] = []
    let done = false
    for (const it of colsM[1]!.match(/<col\b[^>]*?\/>/g) ?? []) {
      const mn = Number(/min="(\d+)"/.exec(it)![1])
      const mx = Number(/max="(\d+)"/.exec(it)![1])
      if (col < mn || col > mx) {
        out.push(it)
        continue
      }
      const rng = (x: number, y: number) => it.replace(/min="\d+"/, `min="${x}"`).replace(/max="\d+"/, `max="${y}"`)
      if (mn < col) out.push(rng(mn, col - 1))
      const mid = rng(col, col)
      out.push(/hidden="/.test(mid) ? mid.replace(/hidden="[^"]*"/, 'hidden="1"') : mid.replace(/\/>$/, ' hidden="1"/>'))
      if (col < mx) out.push(rng(col + 1, mx))
      done = true
    }
    if (!done) out.push(hidCol)
    out.sort((x, y) => Number(/min="(\d+)"/.exec(x)![1]) - Number(/min="(\d+)"/.exec(y)![1]))
    this.xml = this.xml.replace(colsM[0], `<cols>${out.join('')}</cols>`)
  }

  /** Ячейка колонки ID с текстом. */
  private inline(r: number, value: string, s: string): string {
    return `<c r="${this.letters}${r}"${s} t="inlineStr"><is><t>${esc(value)}</t></is></c>`
  }

  /**
   * Записывает или оформляет ячейку колонки в строке `r`: `value = null` — только оформление; занятая ячейка
   * переписывается, только если `overwrite`. Стиль `s` не задан — остаётся свой (у новой ячейки — соседа слева).
   */
  private upsert(r: number, value: string | null, s: string | undefined, overwrite: boolean): UpsertStatus {
    const L = this.letters
    const xml = this.xml
    const mo = new RegExp(`<row r="${r}"(?=[\\s>/])[^>]*?(/?)>`).exec(xml)
    if (!mo) return 'norow'
    const open = mo[0]
    const start = mo.index
    if (mo[1] === '/') {
      // пустая строка <row … /> — раскрываем
      if (value == null && !s) return 'noop'
      const c = value == null ? `<c r="${L}${r}"${s}/>` : this.inline(r, value, s ?? '')
      this.xml = xml.slice(0, start) + open.replace(/\/>$/, '>') + c + '</row>' + xml.slice(start + open.length)
      return value == null ? 'styled' : 'written'
    }
    const end = xml.indexOf('</row>', start)
    const body = xml.slice(start + open.length, end)
    const em = cellRe(L, r).exec(body)
    let newBody: string
    let status: UpsertStatus
    if (em) {
      const occupied = hasValue(em[3])
      if (value != null && (!occupied || overwrite)) {
        const sCell = s ?? styleAttr(em[1]!)
        newBody = body.slice(0, em.index) + (value === '' ? `<c r="${L}${r}"${sCell}/>` : this.inline(r, value, sCell)) + body.slice(em.index + em[0].length)
        status = 'written'
      } else {
        const sFinal = s !== undefined ? s : styleAttr(em[1]!)
        newBody = body.slice(0, em.index) + `<c r="${L}${r}"${em[1]!.replace(/\ss="\d+"/, '')}${sFinal}${em[2]}` + body.slice(em.index + em[0].length)
        status = value != null && occupied ? 'skipped' : 'styled'
      }
    } else {
      // вставляем в нужное место по порядку колонок
      let at = body.length
      for (const m of body.matchAll(/<c r="([A-Z]+)\d+"/g)) {
        if (columnNumber(m[1]!) > this.col) { at = m.index!; break }
      }
      let prevS = ''
      for (const m of body.slice(0, at).matchAll(/<c r="[A-Z]+\d+"([^>]*?)\/?>/g)) prevS = styleAttr(m[1]!)
      const sCell = s ?? prevS
      if (value == null && !sCell) return 'noop'
      newBody = body.slice(0, at) + (value == null ? `<c r="${L}${r}"${sCell}/>` : this.inline(r, value, sCell)) + body.slice(at)
      status = value == null ? 'styled' : 'written'
    }
    const newOpen = open.replace(/spans="(\d+):(\d+)"/, (_m0, a1: string, b1: string) => `spans="${Math.min(Number(a1), this.col)}:${Math.max(Number(b1), this.col)}"`)
    this.xml = xml.slice(0, start) + newOpen + newBody + xml.slice(end)
    return status
  }
}

/** Что записать. */
export interface PatchIdsOptions {
  sheetName: string
  /** Номер колонки ID. */
  col: number
  /**
   * Шапку нужно вписать (её ещё нет); `null` — шапка уже есть (тогда вписывается `ID_HEADER_TITLE`). Пишется в
   * верхнюю строку объединения шапки (`look.mergeTop`); `row` не используется.
   */
  header: { text: string; row?: number } | null
  /** ID по строкам: номер строки → ID. */
  ids: ReadonlyMap<number, string>
  look: IdColumnLook
}

/** Итог правки. */
export interface PatchIdsResult {
  /** Новые байты файла или `null`, если ничего не изменилось. */
  buffer: Uint8Array | null
  written: number
  /** Строки, куда ID не записан (ячейка занята другим значением или строки нет). */
  skipped: number[]
}

/** Стили, которыми оформляется колонка. */
interface ColumnStyles {
  /** Шапка. */
  header: string
  /** Ячейка строки `r` под шапкой — как у образца. */
  donor: (r: number) => string
  /** Ячейки с ID и пустые строки таблицы. */
  data: string
}

/** Шаг 1: шапка «ID sync» стилем образца (TOTAL/ELEMENT), объединена по вертикали (top…bottom); строки под ней — как у образца. */
function writeHeader(sheet: ColumnXml, look: IdColumnLook, title: string, top: number, bottom: number, styles: ColumnStyles): void {
  const keep = new Set<number>()
  for (let r = top; r <= bottom; r++) keep.add(r)
  // прежние объединения другой высоты снимаем, их ячейки — как у образца
  for (const ref of look.oldMerges) {
    if (!sheet.removeMerge(ref)) continue
    const [, r1, r2] = /^[A-Z]+(\d+):[A-Z]+(\d+)$/.exec(ref) ?? []
    for (let r = Number(r1); r <= Number(r2); r++) if (!keep.has(r)) sheet.overwrite(r, '', styles.donor(r))
  }
  for (let r = top; r <= bottom; r++) sheet.overwrite(r, r === top ? title : '', styles.header)
  for (const r of look.below) sheet.overwrite(r, '', styles.donor(r))
  sheet.ensureMerge(top, bottom)
}

/** Шаг 2: ID в пустые ячейки. @returns Сколько записано и строки, куда не записано. */
function writeIds(sheet: ColumnXml, ids: ReadonlyMap<number, string>, s: string): Pick<PatchIdsResult, 'written' | 'skipped'> {
  let written = 0
  const skipped: number[] = []
  for (const [r, value] of [...ids].sort((a, b) => a[0] - b[0])) {
    const st = sheet.write(r, value, s)
    if (st === 'written') written++
    else if (st === 'skipped' || st === 'norow') skipped.push(r)
  }
  return { written, skipped }
}

/** Шаг 3: квадраты везде — пустые ячейки строк таблицы тоже в рамке, все ID — единым стилем. */
function drawBorders(sheet: ColumnXml, look: IdColumnLook, s: string): void {
  for (const r of look.fillRows) sheet.style(r, s)
  sheet.restyleValues(s)
}

/**
 * Вписывает ID и оформляет колонку.
 * @throws {MessageError} В книге нет листа `sheetName` или styles.xml испорчен.
 */
export async function patchIds(file: string, { sheetName, col, header, ids, look }: PatchIdsOptions): Promise<PatchIdsResult> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file))
  const p = await sheetPath(zip, sheetName)
  const part = zip.file(p)
  if (!part) throw new MessageError(message('error.noConsumSheet', { sheet: sheetName }))
  const sheet = new ColumnXml(await part.async('string'), col)
  // единый стиль ячеек ID: самый частый среди уже заполненных ячеек колонки (до правок)
  const common = sheet.commonValueStyle()

  const top = look.mergeTop || ID_HEADER_ROWS.top
  const bottom = look.mergeBottom || ID_HEADER_ROWS.bottom
  const [headerS, plainS, idS] = await addStyles(zip, [HEADER_STYLE, PLAIN_STYLE, ID_STYLE]) as [string, string, string]
  const donor = look.donor ? columnLetters(look.donor) : null
  const donorHeader = donor ? sheet.styleAt(donor, top) : null
  const styles: ColumnStyles = {
    header: donorHeader || headerS,
    donor: (r) => (donor ? sheet.styleAt(donor, r) ?? plainS : plainS),
    data: common || idS,
  }

  writeHeader(sheet, look, header?.text ?? ID_HEADER_TITLE, top, bottom, styles)
  const { written, skipped } = writeIds(sheet, ids, styles.data)
  drawBorders(sheet, look, styles.data)
  sheet.extendDimension()
  sheet.hideColumn()

  if (!sheet.changed) return { buffer: null, written, skipped }
  zip.file(p, sheet.text)
  const buf = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } })
  return { buffer: buf, written, skipped }
}
