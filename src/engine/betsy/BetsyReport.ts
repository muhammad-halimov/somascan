/**
 * Рапорт Betsy (`.docx`, фиша «FISA PRODUS · ELEMENTE DIN BETON ARMAT» или «… PRECOMPRIMAT»): карточка элемента —
 * что за элемент («COD ELEMENT», «Serie», «PROIECT NR», «TURNAT LA») и таблица операций с датой, ответственным
 * и подписью.
 *
 * Строка результата лаборатории (`LAB_ROWS`): у армированного элемента — 6 «a)Rezistenta betonului la decofrare…»,
 * у преднапряжённого (в заголовке «PRECOMPRIMAT») — 7 «a)Rezistenta betonului la transfer…».
 *
 * Betsy собирает страницу из рамок (`FrameDocument`), поэтому поля ищутся по месту: значение — первая рамка
 * справа от подписи в той же строке; ячейки строки результата — рамки на высоте её описания под заголовками
 * «Data» и «Semnatura».
 *
 * Запись (`fill`): прочность — вместо точек «………........» перед «N/mm2» (точки бывают и через перенос строки),
 * дата — в ячейку «Data», подпись — изображением в ячейку «Semnatura» (по размеру ячейки, по центру). Повторная
 * запись заменяет записанное прежде. Остальной документ не меняется.
 *
 * РИСК: рапорт другого вида (без строки результата или без заголовков «Data» и «Semnatura») не узнаётся — ошибка
 * с причиной, файл не меняется.
 */
import { message, MessageError } from '@/shared/messages'
import type { FisaKind } from '@/shared/protocol'
import { calendarDate } from '../dates'
import type { LabSource } from '../laborator/LabHeader'
import { cellAt, FrameDocument, HEADERS, hasDrawing, labelOf, norm, pPrOf, RPR, runsOf, runXml, splitRuns, type Frame, type SignatureImage } from './FrameDocument'

/** Элемент рапорта. */
export interface ReportElement {
  /** «COD ELEMENT»: «PO08-TIP1». */
  code: string
  /** «Serie»: «628». */
  serie: string
  /** «PROIECT NR»: «92/8752». */
  project: string
  /** «TURNAT LA» как в рапорте: «03/11/2026». */
  castText: string
  /** «TURNAT LA» — дата (полночь UTC, как даты Excel) или `null`, если не разобрана. */
  cast: Date | null
}

/** Что сейчас в строке результата лаборатории. */
export interface ReportLabRow {
  /** Номер строки: 6 у армированного элемента, 7 у преднапряжённого. */
  row: number
  /** Прочность перед «N/mm2» или `null` (точки — не заполнено). */
  value: string | null
  /** Текст ячейки «Data». */
  date: string
  /** В ячейке «Semnatura» есть изображение. */
  signed: boolean
}

/** Что пишется в строку результата. */
export interface ReportFill {
  /** Прочность: «33.3». */
  value: string
  /** Дата: «03/11/2026». */
  date: string
  /** Подпись для ячейки «Semnatura» или `null` — прежний рисунок в ячейке остаётся. */
  signature: SignatureImage | null
}

/** Ячейки строки результата. */
interface LabCells {
  description: Frame
  date: Frame
  signature: Frame
}

/** Изображение подписи в рапорте: одно на рапорт, повторная запись его заменяет. */
const SIGNATURE_PART = 'media/somasync-signature.png'
/** Имя рисунка подписи в документе. */
const SIGNATURE_NAME = 'Semnatura laborant'

/**
 * Подпись поля карточки элемента и его значение — в одной строке с этой точностью по высоте, twips (ячейки таблицы
 * операций — точнее: `CELL_TOLERANCE`).
 */
const FIELD_LINE_TOLERANCE = 60

/** Подписи полей рапорта (без регистра, диакритики и двоеточия). */
const LABELS = {
  code: /^cod element$/,
  serie: /^serie$/,
  project: /^proiect nr\.?$/,
  cast: /^turnat la$/,
} as const

/** Строка результата лаборатории в фише. */
export interface LabRowSpec {
  /** Номер операции. */
  row: number
  /** Начало описания строки. */
  text: string
  /**
   * Место прочности в описании: слово перед ним, затем точки «………........» (не заполнено; бывают через пробел
   * или перенос строки) или записанная прочность, затем «N/mm2».
   */
  place: RegExp
  /** Откуда результат в таблице лаборатории. */
  source: LabSource
}

/** Место прочности после слова `word` (`LabRowSpec.place`). */
const valuePlace = (word: string) => new RegExp(`(${word}\\s*)([.…]+(?:\\s*[.…]+)*|\\d+(?:[.,]\\d+)?)(\\s*N\\/mm)`, 'i')

/**
 * Строка результата лаборатории: у армированного элемента — прочность при распалубке, у преднапряжённого — при
 * передаче напряжения.
 */
export const LAB_ROWS: Record<FisaKind, LabRowSpec> = {
  armat: { row: 6, text: 'Rezistenta betonului la decofrare', place: valuePlace('decofr[aă]re'), source: 'decofr' },
  prec: { row: 7, text: 'Rezistenta betonului la transfer', place: valuePlace('transfer'), source: 'transf' },
}

/** Фиша преднапряжённого элемента: «ELEMENTE DIN BETON PRECOMPRIMAT» в заголовке. */
const PREC_TITLE = /beton precomprimat/

/** Дата «03/11/2026» (или «03.11.2026») в полночь UTC; `null` — не дата. */
export function parseReportDate(text: string): Date | null {
  const m = /^\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})\s*$/.exec(text)
  return m ? calendarDate(m[1]!, m[2]!, m[3]!) : null
}

/** Похоже ли имя на рапорт: `.docx`, не замок Word (`~$…`) и не скрытый файл. */
export const isReportName = (name: string): boolean => /\.docx$/i.test(name) && !name.startsWith('~$') && !name.startsWith('.')

/** Последний из рапортов папки (`isReportName`): самый новый по времени изменения, при равном — по имени. */
export function latestReport(reports: ReadonlyArray<{ name: string; mtimeMs: number }>): string | null {
  return [...reports].sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))[0]?.name ?? null
}

/** Рапорт Betsy. */
export class BetsyReport {
  /** Вид фиши: армированный или преднапряжённый элемент. */
  readonly kind: FisaKind
  readonly element: ReportElement
  readonly lab: ReportLabRow
  private readonly doc: FrameDocument

  private constructor(doc: FrameDocument) {
    this.doc = doc
    const frames = doc.frames()
    this.kind = frames.some((f) => PREC_TITLE.test(norm(f.text))) ? 'prec' : 'armat'
    this.element = BetsyReport.readElement(frames)
    this.lab = BetsyReport.readLab(BetsyReport.labCells(frames, this.spec), this.spec)
  }

  /**
   * Читает рапорт.
   * @throws {MessageError} Не `.docx` или не рапорт Betsy (нет строки результата или колонок «Data», «Semnatura»).
   */
  static async open(bytes: Uint8Array): Promise<BetsyReport> {
    return new BetsyReport(await FrameDocument.open(bytes, message('betsy.notDocx')))
  }

  /** Поля элемента: значение — ближайшая рамка с текстом справа от подписи в той же строке (до следующей подписи). */
  private static readElement(frames: readonly Frame[]): ReportElement {
    const isLabel = (f: Frame) => f.text.endsWith(':')
    const value = (pattern: RegExp): string => {
      const label = frames.find((f) => isLabel(f) && pattern.test(labelOf(f.text)))
      if (!label) return ''
      const line = frames.filter((f) => f.text && f !== label && Math.abs(f.y - label.y) <= FIELD_LINE_TOLERANCE && f.x > label.x).sort((a, b) => a.x - b.x)
      const first = line[0]
      return first && !isLabel(first) ? first.text.replace(/\s+/g, ' ') : ''
    }
    const castText = value(LABELS.cast)
    return { code: value(LABELS.code), serie: value(LABELS.serie), project: value(LABELS.project), castText, cast: parseReportDate(castText) }
  }

  /**
   * Ячейки строки результата: описание («a)Rezistenta betonului la decofrare…» или «…la transfer…»), под заголовками
   * «Data» и «Semnatura» — рамки на той же высоте (рамка с текстом, а не рамка с линиями: ближе по месту к заголовку).
   * @throws {MessageError} Строки или колонок нет.
   */
  private static labCells(frames: readonly Frame[], { row, text }: LabRowSpec): LabCells {
    const description = frames.find((f) => norm(f.text).includes(norm(text)))
    if (!description) throw new MessageError(message('betsy.noLabRow', { text }))
    // заголовок колонки — ближайший выше описания; ячейка — в его колонке на высоте описания
    const header = (name: string) =>
      frames.filter((f) => norm(f.text) === name && f.y < description.y).sort((a, b) => b.y - a.y)[0]
    const cell = (column: Frame | undefined) => (column ? cellAt(frames, column, description.y) : undefined)
    const date = cell(header(HEADERS.date))
    const signature = cell(header(HEADERS.signature))
    if (!date || !signature) throw new MessageError(message('betsy.layout', { row }))
    return { description, date, signature }
  }

  /** Что сейчас в строке результата. */
  private static readLab(cells: LabCells, { row, place }: LabRowSpec): ReportLabRow {
    const m = place.exec(cells.description.text)
    const value = m && /\d/.test(m[2]!) ? m[2]! : null
    return { row, value, date: cells.date.text, signed: hasDrawing(cells.signature) }
  }

  /** Строка результата этой фиши. */
  private get spec(): LabRowSpec {
    return LAB_ROWS[this.kind]
  }

  /** Записывает прочность, дату и подпись в строку результата. */
  async fill(fill: ReportFill): Promise<void> {
    const cells = BetsyReport.labCells(this.doc.frames(), this.spec)
    const edits: Array<[Frame, string]> = [
      [cells.description, BetsyReport.withValue(cells.description.xml, fill.value, this.spec)],
      [cells.date, BetsyReport.withText(cells.date.xml, fill.date)],
    ]
    // без подписи прежний рисунок в ячейке остаётся
    if (fill.signature) {
      const size = FrameDocument.fit(fill.signature, cells.signature)
      const drawing = this.doc.drawing(await this.doc.addImage(SIGNATURE_PART, fill.signature.png), size, SIGNATURE_NAME)
      edits.push([cells.signature, FrameDocument.withDrawing(cells.signature, drawing, size.heightTwips)])
    }
    this.doc.apply(edits)
  }

  /** Рапорт в байтах. */
  toBytes(): Promise<Uint8Array> {
    return this.doc.toBytes()
  }

  /**
   * Прочность вместо точек перед «N/mm2» (или вместо прежде записанной) — отдельным прогоном с тем же оформлением;
   * перенос строки среди точек уходит вместе с ними.
   * @throws {MessageError} Места для прочности нет.
   */
  private static withValue(source: string, value: string, { row, place }: LabRowSpec): string {
    // Betsy пишет ячейку одним прогоном с переносами: части — по своим прогонам
    const paragraph = splitRuns(source)
    const runs = runsOf(paragraph)
    const full = runs.map((r) => r.text).join('')
    const m = place.exec(full)
    const noPlace = () => new MessageError(message('betsy.noValuePlace', { row }))
    if (!m) throw noPlace()
    const from = m.index + m[1]!.length
    const to = from + m[2]!.length
    // пробелы вокруг прочности — обычным текстом: повторная запись заменит только саму прочность
    const lead = /\s$/.test(m[1]!) ? '' : ' '
    const trail = /^\s/.test(m[3]!) ? '' : ' '
    // прогоны, в которые попадает заменяемое
    let offset = 0
    const spans = runs.map((r) => {
      const span = { run: r, from: offset, to: offset + r.text.length }
      offset = span.to
      return span
    })
    const touched = spans.filter((s) => s.to > from && s.from < to)
    const first = touched[0]
    const last = touched.at(-1)
    // по краям — текст (его режем), между ними — текст или переносы (убираются целиком)
    if (!first || !last || !first.run.simple || !last.run.simple || touched.some((s) => !s.run.simple && !s.run.space)) throw noPlace()
    const before = first.run.text.slice(0, from - first.from) + lead
    const after = trail + last.run.text.slice(to - last.from)
    const xml = [before && runXml(first.run.rPr, before), runXml(first.run.rPr, value), after && runXml(last.run.rPr, after)].filter(Boolean).join('')
    return paragraph.slice(0, first.run.start) + xml + paragraph.slice(last.run.end)
  }

  /** Текст ячейки целиком заменяется: оформление — первого прогона, без прогонов — знака абзаца. */
  private static withText(paragraph: string, text: string): string {
    const runs = runsOf(paragraph)
    const rPr = runs[0]?.rPr ?? (RPR.exec(pPrOf(paragraph))?.[0] ?? '')
    const bare = runs.length ? paragraph.slice(0, runs[0]!.start) + paragraph.slice(runs.at(-1)!.end) : paragraph
    return bare.replace(/<\/w:p>$/, `${runXml(rPr, text)}</w:p>`)
  }
}
