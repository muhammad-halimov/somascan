/**
 * Постобработка фиши, напечатанной из Betsy в DOCX (`BetsyPrinter`): Betsy печатает по странице (или несколько)
 * на каждый выделенный элемент; в фише остаётся один элемент — первый, серия — диапазоном всех («628:637»),
 * поле DoP убирается.
 *
 * Документ Betsy собран из рамок (`w:framePr`), как рапорт (`BetsyReport`): поля находятся по месту — значение
 * справа от подписи на той же высоте. Страницы делятся разрывами страниц или, без них, повтором первой рамки.
 * Элемент начинается со страницы с «Serie»; страницы без неё — продолжение элемента. Тело документа делится здесь
 * на абзацы и `w:sectPr` по порядку (`FisaBody`); чтение и запись `.docx` — `FrameDocument`.
 *
 * Перед правкой — сверка с выделенным в Betsy (`expect`): число элементов, изделие («COD ELEMENT») и серии.
 * Не совпало, разные изделия, строение не узнано — ошибка, файл не меняется. Уже обработанная фиша (один элемент
 * с серией «628:637») не меняется.
 *
 * РИСК: тело документа — только абзацы (`w:p`) и `w:sectPr`: таблица или другой элемент в теле — строение
 * не узнаётся (ошибка, файл как есть).
 */
import { message, MessageError, type Message } from '@/shared/messages'
import { escapeXml, unescapeXml, xmlAttr } from '../../xml'
import { docxBytes, readDocx } from '../FrameDocument'
import { INTEGER, parseInteger } from './SelectionChecks'

/** Абзацы и свойства раздела тела документа — вперемешку, по порядку. */
const TOKEN = /<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:sectPr\b[\s\S]*?<\/w:sectPr>/g
/** Текст абзаца (`<w:t>`): только текст — переносы строк и табуляции не в счёт (не как `FrameDocument.textOf`). */
const TEXT = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
/** Рамка абзаца. */
const FRAME = /<w:framePr\b[^>]*\/>/

/** Подписи полей: «Serie: 628» (значение — в той же рамке или справа), «DoP», «COD ELEMENT». */
const SERIE = /^\s*seri[ea]\s*:?\s*(\d+)?\s*$/i
const DOP = /^\s*dop\s*:?\s*(\d+)?\s*$/i
const CODE = /^\s*cod\s+element\s*:?\s*(.*?)\s*$/i

/** Поле и его значение (и соседнее поле справа) — в одной строке с этой точностью по высоте, twips. */
const FIELD_LINE_TOLERANCE = 200
/** Значение поля — ближайшее справа: смещение по высоте весит во столько раз больше, чем вправо. */
const LINE_WEIGHT = 5
/** Ширина символа серии и запас рамки, twips; отступ от соседнего поля справа. */
const CHAR_TWIPS = 150
const FRAME_PAD = 100
const NEIGHBOUR_GAP = 60
/** Предел ширины рамки серии без соседа справа, twips. */
const MAX_SERIE_WIDTH = 6000

/** Рамка, twips. */
interface Frame {
  x: number
  y: number
  w: number
  h: number
}

/** Что ожидается в фише по выделенному в Betsy. */
export interface FisaExpect {
  /** Выделено элементов (Pcs). */
  pcs: number
  /** Изделие («Element» в отчётах Betsy = «COD ELEMENT» фиши). */
  item: string
  /** Серии по возрастанию. */
  series: number[]
}

/**
 * Почему серии не идут подряд одним диапазоном. Порядок страниц не в счёт: Betsy печатает элементы в порядке доски,
 * а в фише остаётся первый элемент и серии по возрастанию.
 */
export type SeriesWarning = 'duplicates' | 'gaps'

/** Серии текстом для фиши. */
export interface SeriesLabel {
  /** «628:637»; с разрывами — «1:3, 5:7 [109]» (одиночные — в скобках). */
  text: string
  warnings: SeriesWarning[]
}

/** Элемент фиши: серия и DoP (штрихкод, ID элемента в Betsy); не прочитано — `null`. */
export interface FisaElement {
  serie: number | null
  dop: number | null
}

/** Итог постобработки. */
export interface FisaResult {
  /** Новый документ или `null` — фиша уже обработана, файл не меняется. */
  bytes: Uint8Array | null
  pages: number
  elements: number
  series: number[]
  dops: number[]
  /** Элементы по порядку страниц: серия и DoP каждого (DoP из фиши убирается, здесь — остаётся). */
  ids: FisaElement[]
  /** Серия в фише: «628:637». */
  serie: string
  warnings: SeriesWarning[]
  /** Изделие («COD ELEMENT») или `null`, если не прочитано. */
  item: string | null
  /** DoP найден и убран. */
  dopRemoved: boolean
}

/** Серии диапазоном: [628…637] → «628:637»; [1, 2, 3, 109, 5, 6, 7] → «1:3, 5:7 [109]». */
export function seriesLabel(series: readonly number[]): SeriesLabel {
  const unique = [...new Set(series)].sort((a, b) => a - b)
  const runs: number[][] = []
  for (const n of unique) {
    const run = runs.at(-1)
    if (run && n === run.at(-1)! + 1) run.push(n)
    else runs.push([n])
  }
  const span = (run: number[]) => (run.length === 1 ? String(run[0]) : `${run[0]}:${run.at(-1)}`)
  const main = runs.filter((r) => r.length > 1)
  const kept = main.length ? main : runs.slice(0, 1)
  const extra = runs.filter((r) => !kept.includes(r)).flat()
  const warnings: SeriesWarning[] = []
  if (series.length !== unique.length) warnings.push('duplicates')
  if (runs.length > 1) warnings.push('gaps')
  return { text: kept.map(span).join(', ') + (extra.length ? ` [${extra.join(', ')}]` : ''), warnings }
}

/** Текст абзаца: `<w:t>` подряд, без пробелов по краям. */
const textOf = (token: string) => [...token.matchAll(TEXT)].map((m) => unescapeXml(m[1]!)).join('').trim()

/** Рамка абзаца или `null` (нет атрибута — ноль). */
function frameOf(token: string): Frame | null {
  const tag = FRAME.exec(token)?.[0]
  if (!tag) return null
  const num = (k: string) => Number.parseInt(xmlAttr(tag, `w:${k}`) ?? '0', 10)
  const frame = { x: num('x'), y: num('y'), w: num('w'), h: num('h') }
  return Object.values(frame).every(Number.isFinite) ? frame : null
}

/** Документ фиши: абзацы тела по порядку и их страницы. */
class FisaBody {
  readonly tokens: string[]
  /** Страницы: номера абзацев (без `w:sectPr` в конце тела). */
  readonly pages: number[][]
  private readonly frames: Array<Frame | null>
  private readonly texts: string[]

  constructor(inner: string) {
    this.tokens = inner.match(TOKEN) ?? []
    if (this.tokens.join('') !== inner) throw new MessageError(message('betsyPrint.docxStructure'))
    this.frames = this.tokens.map(frameOf)
    this.texts = this.tokens.map(textOf)
    this.pages = this.splitPages()
  }

  /** Есть ли в конце тела `w:sectPr` (свойства раздела документа). */
  get endsWithSection(): boolean {
    return !!this.tokens.at(-1)?.startsWith('<w:sectPr')
  }

  text(i: number): string {
    return this.texts[i]!
  }

  frame(i: number): Frame | null {
    return this.frames[i]!
  }

  /** Страницы: по разрывам страниц, без них — по повтору первой рамки (Betsy начинает элемент с неё же). */
  private splitPages(): number[][] {
    const body = this.tokens.map((_, i) => i).slice(0, this.endsWithSection ? -1 : undefined)
    const pages: number[][] = []
    let cur: number[] = []
    for (const i of body) {
      const token = this.tokens[i]!
      if (token.includes('w:pageBreakBefore') && cur.length) {
        pages.push(cur)
        cur = []
      }
      cur.push(i)
      if ((token.includes('<w:sectPr') && token.startsWith('<w:p')) || token.includes('w:type="page"')) {
        pages.push(cur)
        cur = []
      }
    }
    if (cur.length) pages.push(cur)
    const filled = pages.filter((p) => p.some((i) => this.texts[i]))
    if (filled.length > 1) return filled
    const first = body.length ? FRAME.exec(this.tokens[body[0]!]!)?.[0] : undefined
    const starts = first ? body.filter((i) => this.tokens[i]!.includes(first)) : []
    if (starts.length < 2) return [body]
    return starts.map((start, k) => body.slice(body.indexOf(start), k + 1 < starts.length ? body.indexOf(starts[k + 1]!) : undefined))
  }

  /**
   * Поле страницы: подпись (самая верхняя из подходящих) и значение — в той же рамке («Serie: 628») или ближайшая
   * рамка справа на той же высоте, текст которой подходит под `value`.
   */
  field(page: readonly number[], label: RegExp, value: RegExp): { label: number | null; at: number | null; text: string | null } {
    const labels = page.filter((i) => label.test(this.texts[i]!)).sort((a, b) => (this.frames[a]?.y ?? 0) - (this.frames[b]?.y ?? 0))
    const lab = labels[0]
    if (lab === undefined) return { label: null, at: null, text: null }
    const own = label.exec(this.texts[lab]!)?.[1]
    if (own) return { label: lab, at: lab, text: own }
    const fl = this.frames[lab]
    if (!fl) return { label: lab, at: null, text: null }
    let best: number | null = null
    let bestDistance = Infinity
    for (const i of page) {
      const f = this.frames[i]
      if (i === lab || !f || !this.texts[i] || !value.test(this.texts[i]!)) continue
      const dy = Math.abs(f.y - fl.y)
      const dx = f.x - fl.x
      const distance = dx + dy * LINE_WEIGHT
      if (dy < FIELD_LINE_TOLERANCE && dx > 0 && distance < bestDistance) [best, bestDistance] = [i, distance]
    }
    return { label: lab, at: best, text: best === null ? null : this.texts[best]! }
  }
}

/** Значение-число («628», «1,021» — тысячи через запятую, «628:637») и любое непустое значение. */
const NUMBER_VALUE = new RegExp(`^(?:${INTEGER})(?::\\d+)?$`)
const ANY_VALUE = /\S/

/** Убирает текст абзаца (прогоны), рамка остаётся. */
const withoutRuns = (token: string) => token.replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, '')

/**
 * Обрабатывает фишу: один элемент, серия диапазоном, без DoP.
 * @param expect Что выделено в Betsy: не совпало — ошибка, файл не меняется.
 * @throws {MessageError} Не `.docx` или строение не узнано, разные изделия, не совпало с выделением, серия не найдена.
 */
export async function fixFisa(bytes: Uint8Array, expect: FisaExpect | null): Promise<FisaResult> {
  const { zip, xml } = await readDocx(bytes, message('betsyPrint.docxStructure'))
  const open = /<w:body\b[^>]*>/.exec(xml)
  const close = xml.lastIndexOf('</w:body>')
  if (!open || close < 0) throw new MessageError(message('betsyPrint.docxStructure'))
  const [b0, b1] = [open.index + open[0].length, close]
  const doc = new FisaBody(xml.slice(b0, b1))
  const { tokens, pages } = doc

  // элементы: страница с «Serie» начинает новый, без неё — продолжение предыдущего
  const elements: number[][] = []
  const series: number[] = []
  const dops: number[] = []
  const ids: FisaElement[] = []
  const codes: Array<string | null> = []
  for (const page of pages) {
    const serie = doc.field(page, SERIE, NUMBER_VALUE)
    if (serie.label === null && elements.length) {
      elements.at(-1)!.push(...page)
      continue
    }
    elements.push([...page])
    const n = parseInteger(serie.text ?? '')
    if (n !== null) series.push(n)
    const dop = parseInteger(doc.field(page, DOP, NUMBER_VALUE).text ?? '')
    if (dop !== null) dops.push(dop)
    ids.push({ serie: n, dop })
    codes.push(doc.field(page, CODE, ANY_VALUE).text)
  }
  const firstPage = pages[0] ?? []
  const items = [...new Set(codes.filter((c): c is string => !!c))].sort()
  const base = { pages: pages.length, elements: elements.length, series, dops, ids, item: items[0] ?? null }
  // серия на первой странице: по ней видно, обработана ли фиша, и её значение заменяется диапазоном
  const firstSerie = doc.field(firstPage, SERIE, NUMBER_VALUE)

  // уже обработана: один элемент с серией «628:637»
  const current = firstSerie.text
  if (elements.length === 1 && current?.includes(':')) return { ...base, bytes: null, serie: current, warnings: [], dopRemoved: false }

  if (items.length > 1) throw new MessageError(message('betsyPrint.docxMixed', { items: items.join(', ') }))
  if (expect) checkExpected(expect, elements.length, codes, items, series)
  if (!series.length) throw new MessageError(message('betsyPrint.docxNoSerie'))
  const label = seriesLabel(series)

  // оставить первый элемент (и свойства раздела документа); разрыв после него не нужен
  const keep = [...elements[0]!, ...(doc.endsWithSection ? [tokens.length - 1] : [])]
  const out = new Map(keep.map((i) => [i, tokens[i]!]))
  const last = elements[0]!.at(-1)!
  if (tokens[last]!.startsWith('<w:p')) out.set(last, tokens[last]!.replace(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g, '').replace(/<w:br w:type="page"\s*\/>/g, ''))

  // DoP: подпись и значение без текста
  const dop = doc.field(firstPage, DOP, NUMBER_VALUE)
  const dopCells = new Set([dop.label, dop.at].filter((i): i is number => i !== null))
  for (const i of dopCells) out.set(i, withoutRuns(out.get(i)!))

  // серия на первой странице: значение заменяется диапазоном, рамка расширяется (не заходя на соседа справа)
  const at = firstSerie.at
  if (at === null || !current) throw new MessageError(message('betsyPrint.docxNoSerie'))
  const old = current
  let replaced = false
  const token = out.get(at)!.replace(TEXT, (all, text: string) => {
    if (replaced || !unescapeXml(text).includes(old)) return all
    replaced = true
    return all.replace(`>${text}<`, `>${escapeXml(unescapeXml(text).replace(old, label.text))}<`)
  })
  if (!replaced) throw new MessageError(message('betsyPrint.docxSerieNotReplaced', { serie: old }))
  out.set(at, widenSerie(doc, firstPage, at, dopCells, token, label.text, old))

  const body = keep.map((i) => out.get(i)!).join('')
  if (!body.includes(escapeXml(label.text))) throw new MessageError(message('betsyPrint.docxSerieNotReplaced', { serie: old }))
  if ([...dopCells].some((i) => textOf(out.get(i)!))) throw new MessageError(message('betsyPrint.docxDopLeft'))
  const fixed = await docxBytes(zip, xml.slice(0, b0) + body + xml.slice(b1))
  return { ...base, bytes: fixed, serie: label.text, warnings: label.warnings, dopRemoved: dopCells.size > 0 }
}

/**
 * Сверка с выделенным в Betsy: число элементов, изделие у каждого, серии.
 * @throws {MessageError} Не совпало.
 */
function checkExpected(expect: FisaExpect, elements: number, codes: ReadonlyArray<string | null>, items: readonly string[], series: readonly number[]): void {
  const sorted = [...series].sort((a, b) => a - b)
  const sameItem = items.length === 1 && items[0]!.trim().toLowerCase() === expect.item.trim().toLowerCase() && !codes.includes(null)
  const sameSeries = sorted.length === expect.series.length && sorted.every((n, i) => n === expect.series[i])
  if (elements === expect.pcs && codes.length === elements && sameItem && sameSeries) return
  const params: Record<string, string | number | Message> = {
    elements,
    pcs: expect.pcs,
    items: items.join(', ') || '—',
    item: expect.item,
    fileSeries: sorted.join(', ') || '—',
    series: expect.series.join(', '),
  }
  throw new MessageError(message('betsyPrint.docxMismatch', params))
}

/**
 * Рамка серии шире под диапазон: не меньше прежней, не заходя на ближайшее поле справа на той же высоте
 * (DoP уже убран — его место свободно).
 */
function widenSerie(doc: FisaBody, page: readonly number[], at: number, free: ReadonlySet<number>, token: string, text: string, old: string): string {
  const f = doc.frame(at)
  if (!f || text === old) return token
  const right = page
    .filter((i) => i !== at && !free.has(i) && doc.text(i))
    .map((i) => doc.frame(i))
    .filter((r): r is Frame => !!r && Math.abs(r.y - f.y) < FIELD_LINE_TOLERANCE && r.x > f.x)
    .map((r) => r.x)
  const limit = right.length ? Math.min(...right) - f.x - NEIGHBOUR_GAP : MAX_SERIE_WIDTH
  const want = Math.max(f.w, CHAR_TWIPS * text.length + FRAME_PAD)
  const width = limit > f.w ? Math.min(want, limit) : f.w
  return token.replace(/(<w:framePr\b[^>]*\bw:w=")\d+(")/, `$1${width}$2`)
}
