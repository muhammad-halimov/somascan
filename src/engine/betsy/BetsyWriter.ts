/**
 * Запись в рапорт Betsy (кнопка «Запись» у лаборатории): результат элемента рапорта из таблицы лаборатории —
 * в строку результата рапорта (прочность, дата) с подписью лаборанта. Армированный элемент — «Rc decofr.»
 * в строку 6, преднапряжённый (фиша «PRECOMPRIMAT») — «Rc transf.» в строку 7 (`BetsyReport.LAB_ROWS`).
 *
 *   sync.mjs --laborator --betsy <Laborator.xlsx> <рапорт.docx>   (подпись — путь в SIGNATURE)
 *
 * Какой рапорт (выбранный вручную или последний в директории), решает главный процесс (`host/files`
 * `resolveBetsyReport`) — так же, как проверка на вкладке «Хранилище»; движок получает сам файл.
 *
 * Порядок:
 *   1. Рапорт открыт в Word — запись не выполняется.
 *   2. Копии таблицы лаборатории (`backup/Laborator`, таблица не меняется) и рапорта (`backup/Betsy` рядом с ним).
 *   3. Элемент и вид рапорта («COD ELEMENT», «Serie», «PROIECT NR», «TURNAT LA») и его строка в таблице лаборатории
 *      (`laborator/LabMatch`: «Data» результата — за 0–3 рабочих дня до «TURNAT LA», выходные не в счёт): нет
 *      такой — ошибка с тем, что искали. Колонка результата должна быть разделена (миграция), остальные — не важно.
 *   4. Защищённая запись (`FileGuard.guardedWrite`, открыт ли рапорт — уже проверено в шаге 1): рапорт пишет другой
 *      прогон или его сохранили во время прогона — запись не выполняется; новый файл проверяется до подмены
 *      и после неё (`verifySaved`: прочность, дата, подпись на месте).
 */
import fs from 'node:fs'
import path from 'node:path'
import { message, MessageError, type Message } from '@/shared/messages'
import { ENGINE_EXIT, FISA_KIND_NAMES } from '@/shared/protocol'
import { throwIfCancelled } from '../Cancel'
import { dateLabel, workdaysBefore } from '../dates'
import { Backups, guardedWriteOrFail, stopMessage, WriteGuard, type BackupFile, type StopCodes } from '../FileGuard'
import { LAB_SOURCES, type LabSource } from '../laborator/LabHeader'
import { LaboratorBook } from '../laborator/LaboratorBook'
import { DATE_WINDOW_DAYS, findLabMatches, missingColumns, valueLabel, type LabMatch, type LabQuery } from '../laborator/LabMatch'
import type { RunReport } from '../RunReport'
import { SafeSave } from '../SafeSave'
import { BetsyReport, LAB_ROWS, type ReportFill } from './BetsyReport'
import { readSignature, type SignatureImage } from './FrameDocument'

/** Параметры записи. */
export interface BetsyWriteOptions {
  /** Таблица лаборатории. */
  lab: string
  /** Рапорт. */
  file: string
  /** Подпись лаборанта (PNG в папке данных программы) или пусто. */
  signature: string
  backupDays: number
  guardOpenFiles: boolean
}

/** Почему рапорт не пишется: открыт в Word, его пишет другой прогон или его сохранили во время прогона. */
const STOP_CODES: StopCodes = { open: 'betsy.open', busy: 'betsy.busy', changed: 'betsy.changed' }

/** Запись в рапорт Betsy. */
export class BetsyWriter {
  private readonly options: BetsyWriteOptions
  private readonly report: RunReport
  private readonly stamp: string
  /** Отмена: проверяется перед сохранением рапорта. */
  private readonly signal: AbortSignal | undefined

  constructor(options: BetsyWriteOptions, report: RunReport, stamp: string, signal?: AbortSignal) {
    this.options = options
    this.report = report
    this.stamp = stamp
    this.signal = signal
  }

  /** @returns Код выхода. */
  async run(): Promise<number> {
    const { lab, file, signature, backupDays, guardOpenFiles } = this.options
    const { report } = this
    const summary = report.summary
    const name = path.basename(file)
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) throw new MessageError(message('betsy.notFound', { path: file }))
    report.say('tech.betsyReport', { file })
    // открытый рапорт: Word не увидит записанное, а его сохранение затрёт его
    const editor = guardOpenFiles ? WriteGuard.open(file) : null
    if (editor) throw new MessageError(stopMessage(editor, STOP_CODES))
    const before = fs.statSync(file)

    // копии — до разбора: и неузнанные файлы остаются в бэкапах
    const backed: BackupFile[] = [{ file: lab, kind: 'laborator' }, { file, kind: 'betsy' }]
    new Backups(backupDays).save(backed, this.stamp)
    report.backedUp(this.stamp, backed)

    const doc = await BetsyReport.open(fs.readFileSync(file))
    const { element } = doc
    if (!element.code) throw new MessageError(message('betsy.noElement', { file: name }))
    if (!element.cast) throw new MessageError(message('betsy.noCast', { file: name, text: element.castText || '—' }))
    const none = message('tech.labNone')
    report.say('tech.betsyElement', { code: element.code, serie: element.serie || none, project: element.project || none, cast: element.castText })

    // армированный — прочность при распалубке («Rc decofr.»), преднапряжённый — при передаче («Rc transf.»)
    const { row, source } = LAB_ROWS[doc.kind]
    const title = LAB_SOURCES[source]
    report.say('tech.betsyKind', { kind: FISA_KIND_NAMES[doc.kind], row, column: title })
    const matches = await this.matchLabEntry(source, { code: element.code, serie: element.serie, project: element.project, date: element.cast })
    const best = matches[0]!

    const fill: ReportFill = { value: valueLabel(best.value), date: dateLabel(best.date, '/'), signature: this.signature(signature) }
    await doc.fill(fill)
    const bytes = await doc.toBytes()
    throwIfCancelled(this.signal)
    // новый файл сначала проверяется: открывается как рапорт
    const check = async (tmp: string) => BetsyReport.open(fs.readFileSync(tmp))
    await guardedWriteOrFail([{ file, before }], { guardOpenFiles: false, note: (n) => report.note(n) }, STOP_CODES, () => SafeSave.bytes(file, bytes, check))

    const problems = await this.verifySaved(file, row, fill)
    summary.problems = problems
    summary.verified = problems.length === 0
    summary.wrote = true
    summary.betsy = {
      report: name,
      element: element.code,
      serie: element.serie,
      cast: element.castText,
      reportRow: row,
      column: title,
      row: best.row,
      value: fill.value,
      bulletin: best.bulletin,
      date: dateLabel(best.date),
      signature: fill.signature ? path.basename(signature) : null,
      others: matches.length - 1,
    }
    report.say('tech.betsySaved', { file: name, row, column: title, value: fill.value, date: fill.date }, 'ok')
    return ENGINE_EXIT.ok
  }

  /**
   * Строка элемента рапорта в таблице лаборатории (`findLabMatches`): колонка результата `source` есть и разделена,
   * колонки элемента есть. Что нашлось — в журнал.
   * @returns Подходящие строки, лучшая первой (хоть одна).
   * @throws {MessageError} Колонок нет, колонка не разделена или подходящей строки нет (с тем, что искали).
   */
  private async matchLabEntry(source: LabSource, query: LabQuery): Promise<LabMatch[]> {
    const { lab } = this.options
    const { report } = this
    const title = LAB_SOURCES[source]
    const book = await LaboratorBook.open(fs.readFileSync(lab))
    const layout = book.layout()
    if (!layout[source]) throw new MessageError(message('betsy.labColumns', { columns: title }))
    const missing = missingColumns(layout)
    if (missing.length) throw new MessageError(message('betsy.labColumns', { columns: missing.join(', ') }))
    const columns = LaboratorBook.splitResult(layout, source, lab, report)
    const matches = findLabMatches(layout, query, columns.value)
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

  /** Подпись лаборанта: PNG из настроек; не выбрана или не читается — рапорт пишется без неё (предупреждение). */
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

  /**
   * Проверка после записи: рапорт читается, в строке результата — записанное.
   * @returns Расхождения (пусто — всё на месте).
   */
  private async verifySaved(file: string, row: number, fill: ReportFill): Promise<Message[]> {
    const saved = await BetsyReport.open(fs.readFileSync(file))
    const problems: Message[] = []
    if (saved.lab.value !== fill.value) problems.push(message('betsy.verifyValue', { row, want: fill.value, got: saved.lab.value ?? '—' }))
    if (saved.lab.date !== fill.date) problems.push(message('betsy.verifyDate', { row, want: fill.date, got: saved.lab.date || '—' }))
    if (fill.signature && !saved.lab.signed) problems.push(message('betsy.verifySignature', { row }))
    return problems
  }
}
