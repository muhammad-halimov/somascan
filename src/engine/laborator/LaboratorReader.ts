/**
 * Чтение таблицы лаборатории («Расширенные → Прочитать таблицу»): последняя запись «Rc decofr.» (прочность,
 * «Nr.bul.» и «Data» — из одной ячейки) и подпись лаборанта — в итог прогона (в журнал).
 *
 *   sync.mjs --laborator --read <Laborator.xlsx | Laborator.xls>        (подпись лаборанта — путь в SIGNATURE)
 *
 * Таблица не меняется, но перед чтением — копия (`backup/Laborator`) в любом случае.
 * Последняя запись — нижняя строка под шапкой с заполненной «Rc decofr.»: лаборант дописывает таблицу вниз, а строки
 * ниже бывают заготовлены заранее (дата и добавка без результатов). Ячейка с опечаткой — как есть, текстом
 * в прочности.
 */
import fs from 'node:fs'
import path from 'node:path'
import { message } from '@/shared/messages'
import { ENGINE_EXIT, type SummaryLabEntry } from '@/shared/protocol'
import { cleanValueText, columnLetters, valueText } from '../Cells'
import { dateLabel } from '../dates'
import { Backups, type BackupFile } from '../FileGuard'
import type { RunReport } from '../RunReport'
import { LAB_SOURCES } from './LabHeader'
import { LaboratorBook, parseResult, type LabLayout } from './LaboratorBook'
import { valueLabel } from './LabMatch'

/** Параметры чтения. */
export interface LabReadOptions {
  /** Таблица лаборатории. */
  file: string
  /** Подпись лаборанта (PNG в папке данных программы) или пусто. */
  signature: string
  backupDays: number
}

/**
 * Последняя запись «Rc decofr.» под шапкой или `null`, если ни одной нет: прочность, «Nr.bul.» и «Data» ячейки
 * (дата — «03.11.2026», нет части — `null`); неразобранная ячейка — её текст в прочности.
 */
export function latestEntry(layout: LabLayout): Omit<SummaryLabEntry, 'signature'> | null {
  const { sheet, header, decofr } = layout
  for (let row = sheet.rowCount; row > header; row--) {
    const raw = valueText(sheet.value(row, decofr))
    if (!raw) continue
    const parsed = parseResult(raw)
    const entry = { row, cell: `${columnLetters(decofr)}${row}`, column: LAB_SOURCES.decofr }
    if (!parsed) return { ...entry, value: cleanValueText(raw), bulletin: null, date: null }
    return { ...entry, value: parsed.value === null ? null : valueLabel(parsed.value), bulletin: parsed.bulletin, date: parsed.date ? dateLabel(parsed.date) : null }
  }
  return null
}

/** Чтение таблицы лаборатории. */
export class LaboratorReader {
  private readonly options: LabReadOptions
  private readonly report: RunReport
  private readonly stamp: string

  constructor(options: LabReadOptions, report: RunReport, stamp: string) {
    this.options = options
    this.report = report
    this.stamp = stamp
  }

  /** @returns Код выхода. */
  async run(): Promise<number> {
    const { file, signature, backupDays } = this.options
    const { report } = this
    const name = path.basename(file)
    // копия — до разбора: и неузнанная таблица остаётся в бэкапах
    const backed: BackupFile[] = [{ file, kind: 'laborator' }]
    new Backups(backupDays).save(backed, this.stamp)
    report.backedUp(this.stamp, backed)

    const book = await LaboratorBook.open(fs.readFileSync(file))
    const layout = book.layout()
    LaboratorBook.resultColumn(layout, 'decofr', report)

    const entry = latestEntry(layout)
    if (!entry) {
      report.say('tech.labEmpty', { file: name })
      return ENGINE_EXIT.ok
    }
    const empty = message('tech.labNone')
    report.say('tech.labLatest', { row: entry.row, cell: entry.cell, value: entry.value ?? empty, bulletin: entry.bulletin ?? empty, date: entry.date ?? empty }, 'ok')
    const signed = !!signature && fs.existsSync(signature)
    if (signature && !signed) report.warning(message('laborator.signatureMissing'))
    report.say(signed ? 'tech.labSignature' : 'tech.labNoSignature', signed ? { file: path.basename(signature) } : undefined)
    report.summary.lab = { ...entry, signature: signed ? path.basename(signature) : null }
    return ENGINE_EXIT.ok
  }
}
