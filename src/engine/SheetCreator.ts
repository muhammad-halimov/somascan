/**
 * Создание недостающих листов проектов в Sarjele: листы включённых проектов с «создавать лист», которых нет в книге.
 *
 *   sync.mjs --create-sheets [--apply] <Consum.xlsx> <Sarjele.xlsx> <Probe.xlsx>
 *
 * С записью — защищённая запись Sarjele (`guardedWrite`): открыт в редакторе, занят другим прогоном или сохранён
 * во время прогона — листы не создаются (ошибка с причиной: действие разовое, само оно не повторится); затем бэкап,
 * новые листы и подмена файла (`SafeSave`).
 */
import fs from 'node:fs'
import ExcelJS from 'exceljs'
import { ENGINE_EXIT } from '@/shared/protocol'
import { SarjeleWriter } from './books/SarjeleWriter'
import type { EngineOptions } from './EngineOptions'
import { Backups, FAIL_CODES, guardedWriteOrFail, type BackupFile } from './FileGuard'
import type { RunReport } from './RunReport'
import { SafeSave } from './SafeSave'

/** Параметры создания листов. */
export type SheetCreatorOptions = Pick<EngineOptions, 'sarjele' | 'projects' | 'apply' | 'guardOpenFiles' | 'backupDays'>

/** Создание недостающих листов проектов. */
export class SheetCreator {
  private readonly options: SheetCreatorOptions
  private readonly report: RunReport
  private readonly stamp: string

  constructor(options: SheetCreatorOptions, report: RunReport, stamp: string) {
    this.options = options
    this.report = report
    this.stamp = stamp
  }

  /** @returns Код выхода. */
  async run(): Promise<number> {
    const { sarjele, apply, guardOpenFiles, backupDays } = this.options
    const { report } = this
    const before = fs.statSync(sarjele)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(sarjele)
    const missing = this.missing(wb.worksheets.map((w) => w.name))
    if (!missing.length) {
      report.say('tech.sheetsPresent', undefined, 'ok')
      return ENGINE_EXIT.ok
    }
    report.summary.sheets = missing
    report.say('tech.sheetsMissing', { sheets: missing.map((x) => `«${x}»`).join(', ') })
    if (!apply) {
      report.line()
      report.say('tech.dryRunCreate')
      return ENGINE_EXIT.ok
    }
    const backed: BackupFile[] = [{ file: sarjele, kind: 'sarjele' }]
    await guardedWriteOrFail([{ file: sarjele, before }], { guardOpenFiles, note: (n) => report.note(n) }, FAIL_CODES, async () => {
      new Backups(backupDays).save(backed, this.stamp)
      report.backedUp(this.stamp, backed)
      new SarjeleWriter(wb, { heats: new Map(), journal: new Set() }).createSheets(missing, (name) => report.say('tech.sheetCreated', { name }, 'ok'))
      await SafeSave.workbook(sarjele, wb)
    })
    report.summary.wrote = true
    return ENGINE_EXIT.ok
  }

  /** Листы включённых проектов с «создавать лист», которых нет среди `present`, без повторов. */
  private missing(present: readonly string[]): string[] {
    const wanted = this.options.projects.filter((p) => p.enabled !== false && p.sheet && p.create && !present.includes(p.sheet))
    return [...new Set(wanted.map((p) => p.sheet))]
  }
}
