/**
 * Результат лаборатории — в фишу Betsy (печать фиши у контроля качества, `print/BetsyPrinter`): прочность элемента
 * фиши из таблицы лаборатории — в строку результата фиши (прочность, дата) с подписью лаборанта. Армированный
 * элемент — «Rc decofr.» в строку 6, преднапряжённый (фиша «PRECOMPRIMAT») — «Rc transf.» в строку 7
 * (`BetsyReport.LAB_ROWS`).
 *
 * Порядок:
 *   1. Копия таблицы лаборатории (`backup/Laborator`; таблица не меняется) — до разбора: с чем сверялись, остаётся.
 *   2. Элемент и вид фиши («COD ELEMENT», «Serie», «PROIECT NR», «TURNAT LA») и его строка в таблице лаборатории
 *      (`laborator/LabMatch`: прочность, «Nr.bul.» и «Data» — из одной ячейки результата, «Data» — за 0–3 рабочих дня
 *      до «TURNAT LA», выходные не в счёт): нет такой — ошибка с тем, что искали.
 *   3. Фиша с записанным результатом — байтами: сохраняет её печать (вместе с подписями технолога и цеха),
 *      она же сверяет записанное (`verify`).
 *
 * Результата может не быть (таблица не задана, недоступна или не узнана, строки нет): фиша уже напечатана
 * и остаётся без него — печать сообщает об этом предупреждением (`BetsyPrinter`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { message, MessageError, type Message } from '@/shared/messages'
import { FISA_KIND_NAMES, type SummaryFisaLab } from '@/shared/protocol'
import { dateLabel, workdaysBefore } from '../dates'
import { Backups, type BackupFile } from '../FileGuard'
import { LAB_SOURCES, type LabSource } from '../laborator/LabHeader'
import { LaboratorBook } from '../laborator/LaboratorBook'
import { DATE_WINDOW_DAYS, findLabMatches, missingColumns, valueLabel, type LabMatch, type LabQuery } from '../laborator/LabMatch'
import type { RunReport } from '../RunReport'
import { BetsyReport, LAB_ROWS, type ReportFill } from './BetsyReport'
import { readSignature, type SignatureImage } from './FrameDocument'

/** Откуда результат. */
export interface LabResultOptions {
  /** Таблица лаборатории. */
  lab: string
  /** Подпись лаборанта (PNG в папке данных программы) или пусто. */
  signature: string
  backupDays: number
}

/** Фиша с записанным результатом лаборатории. */
export interface FilledFisa {
  bytes: Uint8Array
  /** Строка результата фиши и что в неё записано (для сверки после сохранения). */
  row: number
  fill: ReportFill
  /** Что записано — в итог печати. */
  summary: SummaryFisaLab
}

/** Результат лаборатории в фишу. */
export class LabResult {
  private readonly options: LabResultOptions
  private readonly report: RunReport
  private readonly stamp: string

  constructor(options: LabResultOptions, report: RunReport, stamp: string) {
    this.options = options
    this.report = report
    this.stamp = stamp
  }

  /**
   * Записывает результат лаборатории в фишу `name` (байты DOCX).
   * @throws {MessageError} Таблицы нет или она не узнана, фиша не узнана (нет элемента, даты, строки результата),
   *   колонок нет, подходящей строки в таблице нет.
   */
  async fill(bytes: Uint8Array, name: string): Promise<FilledFisa> {
    const { lab, signature, backupDays } = this.options
    const { report } = this
    if (!fs.existsSync(lab) || fs.statSync(lab).isDirectory()) throw new MessageError(message('betsy.notFound', { path: lab }))
    // копия — до разбора: и неузнанная таблица остаётся в бэкапах
    const backed: BackupFile[] = [{ file: lab, kind: 'laborator' }]
    new Backups(backupDays).save(backed, this.stamp)
    report.backedUp(this.stamp, backed)

    const doc = await BetsyReport.open(bytes)
    const { element } = doc
    if (!element.code) throw new MessageError(message('betsy.noElement', { file: name }))
    if (!element.cast) throw new MessageError(message('betsy.noCast', { file: name, text: element.castText || '—' }))
    const none = message('tech.labNone')
    report.say('tech.betsyElement', { code: element.code, serie: element.serie || none, project: element.project || none, cast: element.castText })

    // армированный — прочность при распалубке («Rc decofr.»), преднапряжённый — при передаче («Rc transf.»)
    const { row, source } = LAB_ROWS[doc.kind]
    const title = LAB_SOURCES[source]
    report.say('tech.betsyKind', { kind: FISA_KIND_NAMES[doc.kind], row, column: title })
    const matches = await this.match(source, { code: element.code, serie: element.serie, project: element.project, date: element.cast })
    const best = matches[0]!

    const fill: ReportFill = { value: valueLabel(best.value), date: dateLabel(best.date, '/'), signature: this.signature(signature) }
    await doc.fill(fill)
    report.say('tech.betsySaved', { file: name, row, column: title, value: fill.value, date: fill.date }, 'ok')
    return {
      bytes: await doc.toBytes(),
      row,
      fill,
      summary: {
        element: element.code,
        cast: element.castText,
        reportRow: row,
        column: title,
        row: best.row,
        value: fill.value,
        bulletin: best.bulletin,
        date: dateLabel(best.date),
        signature: fill.signature ? path.basename(signature) : null,
        others: matches.length - 1,
      },
    }
  }

  /**
   * Сверка сохранённой фиши: в строке результата — записанное.
   * @returns Расхождения (пусто — всё на месте).
   */
  static async verify(bytes: Uint8Array, { row, fill }: Pick<FilledFisa, 'row' | 'fill'>): Promise<Message[]> {
    const saved = await BetsyReport.open(bytes)
    const problems: Message[] = []
    if (saved.lab.value !== fill.value) problems.push(message('betsy.verifyValue', { row, want: fill.value, got: saved.lab.value ?? '—' }))
    if (saved.lab.date !== fill.date) problems.push(message('betsy.verifyDate', { row, want: fill.date, got: saved.lab.date || '—' }))
    if (fill.signature && !saved.lab.signed) problems.push(message('betsy.verifySignature', { row }))
    return problems
  }

  /**
   * Строка элемента фиши в таблице лаборатории (`findLabMatches`): колонка результата `source` и колонки элемента
   * есть. Что нашлось — в журнал.
   * @returns Подходящие строки, лучшая первой (хоть одна).
   * @throws {MessageError} Колонок нет или подходящей строки нет (с тем, что искали).
   */
  private async match(source: LabSource, query: LabQuery): Promise<LabMatch[]> {
    const { lab } = this.options
    const { report } = this
    const title = LAB_SOURCES[source]
    const book = await LaboratorBook.open(fs.readFileSync(lab))
    const layout = book.layout()
    if (!layout[source]) throw new MessageError(message('betsy.labColumns', { columns: title }))
    const missing = missingColumns(layout)
    if (missing.length) throw new MessageError(message('betsy.labColumns', { columns: missing.join(', ') }))
    const matches = findLabMatches(layout, query, LaboratorBook.resultColumn(layout, source, report))
    const best = matches[0]
    if (!best) {
      const from = dateLabel(workdaysBefore(query.date, DATE_WINDOW_DAYS))
      throw new MessageError(message('betsy.noLabEntry', { code: query.code, column: title, from, to: dateLabel(query.date) }))
    }
    report.say('tech.betsyMatch', { row: best.row, cell: best.cell, column: title, value: valueLabel(best.value), bulletin: best.bulletin, date: dateLabel(best.date) }, 'ok')
    if (matches.length > 1) report.say('tech.betsyOthers', { n: matches.length - 1, rows: matches.slice(1).map((m) => m.row).join(', ') })
    if (query.serie && !best.serie) report.warning(message('betsy.serieNotFound', { serie: query.serie, row: best.row }))
    return matches
  }

  /** Подпись лаборанта: PNG из настроек; не выбрана или не читается — результат пишется без неё (предупреждение). */
  private signature(file: string): SignatureImage | null {
    const { report } = this
    if (!file) {
      report.warning(message('betsy.noSignature'))
      report.say('tech.labNoSignature')
      return null
    }
    const image = readSignature(file)
    if (!image) {
      report.warning(message('laborator.signatureMissing'))
      return null
    }
    report.say('tech.labSignature', { file: path.basename(file) })
    return image
  }
}
