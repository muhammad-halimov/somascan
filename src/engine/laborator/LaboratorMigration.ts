/**
 * Миграция таблицы лаборатории: бюллетень и дата из общей ячейки — в свои колонки (`LaboratorBook`).
 *
 *   sync.mjs --laborator --migrate [--apply] <Laborator.xlsx>
 *
 * Порядок:
 *   1. Шапка и колонки; таблица уже разделена — изменений нет. Разделённая прежде без «Rc transf.» — делится
 *      только она.
 *   2. План: какие ячейки делятся, какие остаются как были (опечатка, объединение) — с причиной в журнале.
 *   3. С записью: таблица открыта в редакторе или её пишет другой прогон — миграция не выполняется (ошибка
 *      с причиной: это разовое действие, само оно не повторится).
 *   4. Проверка новой книги до подмены (прежние значения на своих местах со сдвигом, разделённые — в новых колонках),
 *      бэкап (`backup/Laborator`), затем оригинал переименовывается в «<имя> Orig.xlsx» (есть — «<имя> Orig 2.xlsx»
 *      и дальше: прежний оригинал не затирается), а новая книга ложится на место таблицы (`SafeSave.bytesKeeping`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { message, MessageError } from '@/shared/messages'
import { ENGINE_EXIT } from '@/shared/protocol'
import { cellText, cellValue } from '../Cells'
import { dateLabel } from '../dates'
import { Backups, guardedWriteOrFail, type BackupFile, type StopCodes } from '../FileGuard'
import type { RunReport } from '../RunReport'
import { SafeSave } from '../SafeSave'
import { resultColumns } from './LabHeader'
import { finalAddress, finalColumn, LaboratorBook, type LabLayout, type SplitPlan } from './LaboratorBook'

/** Параметры миграции. */
export interface LabMigrationOptions {
  /** Таблица лаборатории. */
  file: string
  apply: boolean
  guardOpenFiles: boolean
  backupDays: number
}

/** Почему миграция не выполняется: таблица открыта, её пишет другой прогон или её сохранили во время прогона. */
const STOP_CODES: StopCodes = { open: 'laborator.open', busy: 'laborator.busy', changed: 'laborator.changed' }

/**
 * Имя, под которым остаётся оригинал: «Laborator.xlsx» → «Laborator Orig.xlsx»; такой уже есть (таблицу делили
 * прежде) — «Laborator Orig 2.xlsx», «Laborator Orig 3.xlsx»…
 */
export function originalName(file: string): string {
  const ext = path.extname(file)
  const name = (n: number) => path.join(path.dirname(file), `${path.basename(file, ext)} Orig${n > 1 ? ` ${n}` : ''}${ext}`)
  let n = 1
  while (fs.existsSync(name(n))) n++
  return name(n)
}

/** Миграция таблицы лаборатории. */
export class LaboratorMigration {
  private readonly options: LabMigrationOptions
  private readonly report: RunReport
  private readonly stamp: string

  constructor(options: LabMigrationOptions, report: RunReport, stamp: string) {
    this.options = options
    this.report = report
    this.stamp = stamp
  }

  /** @returns Код выхода. */
  async run(): Promise<number> {
    const { file, apply } = this.options
    const { report } = this
    const summary = report.summary
    const name = path.basename(file)
    const before = fs.statSync(file)
    const book = await LaboratorBook.open(fs.readFileSync(file))
    const layout = book.layout()
    if (!layout.splits.length) {
      report.say('tech.labAlready', { file: name })
      return ENGINE_EXIT.ok
    }
    const plan = book.plan(layout)
    report.say('tech.labRead', { sheet: layout.sheet.name, row: layout.header, rows: plan.rows })
    for (const split of layout.splits) {
      const cells = plan.cells.filter((c) => c.split === split).length
      summary.split.push({ column: split.title, cells })
      report.say('tech.labColumn', { column: split.title, cell: finalAddress(layout, layout.header, split.column), cells }, 'plan')
    }
    for (const kept of plan.kept) {
      const why = kept.why === 'merged' ? message('laborator.merged') : message('laborator.unparsed', { text: kept.text.replace(/\s+/g, ' ') })
      const cell = finalAddress(layout, kept.row, kept.split.column)
      summary.skipped.push({ project: null, element: cell, reason: why })
      report.caution('tech.labSkipped', { cell, why })
    }
    if (!apply) {
      report.line()
      report.say('tech.dryRun')
      return ENGINE_EXIT.ok
    }

    const keep = originalName(file)
    const backed: BackupFile[] = [{ file, kind: 'laborator' }]
    // открытая таблица: сохранение из редактора вернуло бы прежний вид поверх разделённого
    await guardedWriteOrFail([{ file, before }], { guardOpenFiles: this.options.guardOpenFiles, note: (n) => report.note(n) }, STOP_CODES, async () => {
      const original = book.snapshot()
      book.split(layout, plan)
      const bytes = await book.toBytes()
      this.verify(await LaboratorBook.open(bytes), original, layout, plan, name)
      new Backups(this.options.backupDays).save(backed, this.stamp)
      report.backedUp(this.stamp, backed)
      await SafeSave.bytesKeeping(file, bytes, keep)
    })
    summary.original = path.basename(keep)
    summary.wrote = true
    summary.verified = true
    report.say('tech.labSaved', { file: name, original: summary.original }, 'ok')
    return ENGINE_EXIT.ok
  }

  /**
   * Сверка новой книги до подмены файла: прежние значения всех листов на своих местах (на листе таблицы — со сдвигом
   * колонок), кроме шапки и разделённых ячеек делимых колонок; разделённые — в своих новых колонках.
   * @throws {MessageError} `laborator.integrity` — таблица не меняется.
   */
  private verify(saved: LaboratorBook, original: Map<string, string>, layout: LabLayout, plan: SplitPlan, file: string): void {
    const sheet = layout.sheet.name
    const changed = new Set(plan.cells.map((c) => `${c.row}:${c.split.column}`))
    const splitColumns = new Set(layout.splits.map((s) => s.column))
    const now = saved.snapshot()
    const fail = (row: number, column: number) => new MessageError(message('laborator.integrity', { cell: `${sheet}!${finalAddress(layout, row, column)}`, file }))
    for (const [key, value] of original) {
      const [where, place] = key.split(/!(?=\d+:\d+$)/) as [string, string]
      const [row, column] = place.split(':').map(Number) as [number, number]
      if (where !== sheet) {
        if (now.get(key) !== value) throw new MessageError(message('laborator.integrity', { cell: key, file }))
        continue
      }
      if (changed.has(`${row}:${column}`) || (row === layout.header && splitColumns.has(column))) continue
      if (now.get(`${sheet}!${row}:${finalColumn(layout, column)}`) !== value) throw fail(row, column)
    }
    const target = saved.workbook.getWorksheet(sheet)!
    for (const { row, split, parsed } of plan.cells) {
      const { value, bulletin, date } = resultColumns(finalColumn(layout, split.column), split.withValue)
      const savedDate = cellValue(target.getCell(row, date))
      const ok =
        (value === null || cellValue(target.getCell(row, value)) === parsed.value) &&
        cellText(target.getCell(row, bulletin)) === (parsed.bulletin ?? '') &&
        (parsed.date ? savedDate instanceof Date && dateLabel(savedDate) === dateLabel(parsed.date) : savedDate === null)
      if (!ok) throw fail(row, split.column)
    }
  }
}
