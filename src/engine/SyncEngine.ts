/**
 * Движок синхронизации: одна команда за запуск.
 *
 *   sync           прочитать файлы, построить план, напечатать его, с `--apply` — записать (`SyncWriter`)
 *   scan           связи элементов с блоками для вкладки «Связи» → JSON_OUT
 *   create-sheets  создать недостающие листы проектов в Sarjele
 *   restore        откатить файлы к бэкапу
 *   bridge         перенести бирки с телефонов из копии Probe в Google Drive в Probe (`ProbeBridge`)
 *   lab-migrate    разделить бюллетень и дату в таблице лаборатории (`laborator/LaboratorMigration`)
 *   lab-read       последняя запись таблицы лаборатории — в итог, таблица не меняется (`laborator/LaboratorReader`)
 *   betsy-write    результат лаборатории элемента рапорта Betsy — в строку 6 рапорта (`betsy/BetsyWriter`)
 *   betsy-print    печать фиши выделенного на доске Betsy в DOCX (`betsy/print/BetsyPrinter`, только Windows)
 *
 * Итог прогона (`RunSummary`) пишется в JSON_OUT и при ошибке. Код выхода: 0 — готово, 1 — ошибка,
 * 3 — запись отложена (файл открыт в редакторе или занят другим прогоном).
 */
import fs from 'node:fs'
import ExcelJS from 'exceljs'
import { message, MessageError } from '@/shared/messages'
import { ENGINE_EXIT, type RunSummary } from '@/shared/protocol'
import { isTableDesk } from '@/shared/settings'
import { SarjeleWriter } from './books/SarjeleWriter'
import type { EngineOptions } from './EngineOptions'
import { BetsyPrinter } from './betsy/print/BetsyPrinter'
import { BetsyWriter } from './betsy/BetsyWriter'
import { CancelledError } from './Cancel'
import { Backups, type BackupFile } from './FileGuard'
import { LaboratorMigration } from './laborator/LaboratorMigration'
import { LaboratorReader } from './laborator/LaboratorReader'
import { hasChanges, Planner } from './planning/Planner'
import { ProbeBridge } from './ProbeBridge'
import { consoleSink, RunReport, type TextSink } from './RunReport'
import { SafeSave, SyncWriter } from './SyncWriter'
import { Workspace } from './Workspace'

/** Версия движка: подставляет сборка (`vite.engine.config.ts`), в проверках не определена. */
declare const __ENGINE_VERSION__: string | undefined
export const ENGINE_VERSION: string = typeof __ENGINE_VERSION__ === 'string' ? __ENGINE_VERSION__ : 'dev'

/** Выполняет одну команду движка. */
export class SyncEngine {
  private readonly options: EngineOptions
  private readonly out: TextSink
  /** Метка прогона (бэкапы). */
  private readonly stamp: string
  /** Отмена прогона (запись в рапорт Betsy, печать из Betsy). */
  private readonly signal: AbortSignal | undefined

  constructor(options: EngineOptions, out: TextSink = consoleSink, now = new Date(), signal?: AbortSignal) {
    this.options = options
    this.out = out
    this.stamp = Backups.stamp(now)
    this.signal = signal
  }

  /** @returns Код выхода процесса. */
  async run(): Promise<number> {
    const { options } = this
    if (options.command === 'scan') {
      if (!this.filesGiven()) return ENGINE_EXIT.error
      try {
        const ws = await Workspace.load(options, new RunReport(this.out, 'sync', false))
        this.writeJson(ws.scan())
        return ENGINE_EXIT.ok
      } catch (e) {
        if (!(e instanceof MessageError)) throw e
        this.out.msg('err', e.msg, 'err')
        this.writeJson({ error: e.msg })
        return ENGINE_EXIT.error
      }
    }
    const command: RunSummary['command'] = options.command
    const report = new RunReport(this.out, command, options.apply)
    try {
      if (command === 'restore') return this.restore(report)
      if (command === 'bridge') return await this.bridge(report)
      if (command === 'lab-migrate') return await this.labMigrate(report)
      if (command === 'lab-read') return await this.labRead(report)
      if (command === 'betsy-write') return await this.betsyWrite(report)
      if (command === 'betsy-print') return await this.betsyPrint(report)
      if (!this.filesGiven()) {
        report.summary.error = message('error.usage')
        return ENGINE_EXIT.error
      }
      return command === 'create-sheets' ? await this.createSheets(report) : await this.sync(report)
    } catch (e) {
      if (e instanceof CancelledError) {
        report.say('tech.cancelled', undefined, 'warn')
        return ENGINE_EXIT.cancelled
      }
      // ошибка прогона: итог с причиной уходит в окно, стек — в технический журнал
      if (e instanceof MessageError) report.fail(e.msg)
      else {
        report.summary.error = message('error.other', { error: (e as Error).message ?? String(e) })
        this.out.warn((e as Error).stack ?? String(e))
      }
      return ENGINE_EXIT.error
    } finally {
      this.writeJson(report.summary)
    }
  }

  /** Заданы ли все три файла. */
  private filesGiven(): boolean {
    const { consum, sarjele, probe } = this.options
    if (consum && sarjele && probe) return true
    this.out.msg('err', message('tech.usage'), 'err')
    return false
  }

  /** Записывает JSON итога, если путь задан. */
  private writeJson(data: unknown): void {
    if (this.options.jsonOut) fs.writeFileSync(this.options.jsonOut, JSON.stringify(data))
  }

  /** Синхронизация: план и (с `--apply`) запись. */
  private async sync(report: RunReport): Promise<number> {
    const { options } = this
    report.say('tech.engine', { version: ENGINE_VERSION })
    const ws = await Workspace.load(options, report)
    report.overview(ws)
    const planner = new Planner(ws)
    const result = planner.build()
    report.plan(ws, result)
    if (!options.apply) {
      report.line()
      report.say('tech.dryRun')
      return ENGINE_EXIT.ok
    }
    const changes = planner.changes(result)
    if (!hasChanges(changes)) return ENGINE_EXIT.ok
    const outcome = await new SyncWriter(ws, report, this.stamp).write(result, changes)
    report.summary.wrote = outcome.wrote
    report.summary.consumAfter = outcome.consumAfter
    report.summary.deferred = outcome.deferred
    report.summary.problems = outcome.problems ?? []
    report.summary.verified = outcome.problems ? outcome.problems.length === 0 : null
    return outcome.deferred.length ? ENGINE_EXIT.deferred : ENGINE_EXIT.ok
  }

  /** Бирки с телефонов из копии Probe в Probe (`--bridge [--apply] <копия> <Probe>`). */
  private async bridge(report: RunReport): Promise<number> {
    const { options } = this
    if (!options.copy || !options.probe) {
      report.summary.error = message('error.bridgeUsage')
      return ENGINE_EXIT.error
    }
    report.say('tech.engine', { version: ENGINE_VERSION })
    return new ProbeBridge(options, report, this.stamp).run()
  }

  /** Миграция таблицы лаборатории (`--laborator --migrate [--apply] <Laborator.xlsx>`). */
  private async labMigrate(report: RunReport): Promise<number> {
    const { options } = this
    const desk = options.desk
    if (desk?.kind !== 'laborator' || !desk.file || !options.migrateOnly) {
      report.summary.error = message('error.labUsage')
      return ENGINE_EXIT.error
    }
    report.say('tech.engine', { version: ENGINE_VERSION })
    return new LaboratorMigration({ file: desk.file, apply: options.apply, guardOpenFiles: options.guardOpenFiles, backupDays: options.backupDays }, report, this.stamp).run()
  }

  /** Последняя запись таблицы лаборатории (`--laborator --read <Laborator.xlsx>`); таблица не меняется. */
  private async labRead(report: RunReport): Promise<number> {
    const { options } = this
    const desk = options.desk
    if (desk?.kind !== 'laborator' || !desk.file) {
      report.summary.error = message('error.labUsage')
      return ENGINE_EXIT.error
    }
    report.say('tech.engine', { version: ENGINE_VERSION })
    return new LaboratorReader({ file: desk.file, signature: options.signature, backupDays: options.backupDays }, report, this.stamp).run()
  }

  /** Результат лаборатории — в рапорт Betsy (`--laborator --betsy <Laborator.xlsx> <рапорт.docx>`). */
  private async betsyWrite(report: RunReport): Promise<number> {
    const { options } = this
    const desk = options.desk
    if (desk?.kind !== 'laborator' || !desk.file || !options.betsy) {
      report.summary.error = message('error.betsyUsage')
      return ENGINE_EXIT.error
    }
    report.say('tech.engine', { version: ENGINE_VERSION })
    const writer = new BetsyWriter({ lab: desk.file, file: options.betsy, signature: options.signature, backupDays: options.backupDays, guardOpenFiles: options.guardOpenFiles }, report, this.stamp, this.signal)
    return writer.run()
  }

  /** Печать фиши из Betsy (`--calitate --print [--apply] <директория рапортов>`). */
  private async betsyPrint(report: RunReport): Promise<number> {
    const { options } = this
    if (options.desk?.kind !== 'calitate' || !options.betsy) {
      report.summary.error = message('error.betsyPrintUsage')
      return ENGINE_EXIT.error
    }
    report.say('tech.engine', { version: ENGINE_VERSION })
    return new BetsyPrinter({ dir: options.betsy, apply: options.apply, backupDays: options.backupDays }, report, this.stamp, this.signal).run()
  }

  /** Создаёт недостающие листы проектов (`--create-sheets [--apply]`). */
  private async createSheets(report: RunReport): Promise<number> {
    const { options } = this
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(options.sarjele)
    const present = wb.worksheets.map((w) => w.name)
    const missing = [...new Set(options.projects.filter((p) => p.enabled !== false && p.sheet && p.create && !present.includes(p.sheet)).map((p) => p.sheet))]
    if (!missing.length) {
      report.say('tech.sheetsPresent', undefined, 'ok')
      return ENGINE_EXIT.ok
    }
    report.summary.sheets = missing
    report.say('tech.sheetsMissing', { sheets: missing.map((x) => `«${x}»`).join(', ') })
    if (!options.apply) {
      report.line()
      report.say('tech.dryRunCreate')
      return ENGINE_EXIT.ok
    }
    new Backups(options.backupDays).save([{ file: options.sarjele, kind: 'sarjele' }], this.stamp)
    report.summary.backup = this.stamp
    report.say('tech.backup', { stamp: this.stamp, files: `"${options.sarjele}"` }, 'ok')
    new SarjeleWriter(wb, { heats: new Map(), journal: new Set() }).createSheets(missing, (name) => report.say('tech.sheetCreated', { name }, 'ok'))
    for (const n of await SafeSave.lockedWorkbook(options.sarjele, wb)) report.note(n)
    report.summary.wrote = true
    return ENGINE_EXIT.ok
  }

  /**
   * Откат к бэкапу (`--restore [метка] …`); без метки — список меток. Цех — Sarjele и Probe (Consum — если есть копия),
   * рабочее место с одной таблицей — его таблица (у рабочего места без таблиц откатывать нечего).
   */
  private restore(report: RunReport): number {
    const { options } = this
    const { stamp, consums } = options.restore!
    const desk = options.desk
    const kind = desk ? desk.kind : null
    if (kind && !isTableDesk(kind)) {
      report.summary.error = message('error.usage')
      return ENGINE_EXIT.error
    }
    const required: BackupFile[] = desk && kind ? [{ file: desk.file, kind }] : [{ file: options.sarjele, kind: 'sarjele' }, { file: options.probe, kind: 'probe' }]
    if (!stamp) {
      const stamps = Backups.stamps(required[0]!)
      report.say('tech.backupsTitle', { list: stamps.length ? '' : message('tech.none') })
      for (const s of stamps) report.line(`  ${s}`)
      return ENGINE_EXIT.ok
    }
    try {
      const r = Backups.restore(stamp, required, consums.map((file) => ({ file, kind: 'consum' as const })))
      report.summary.restored = { stamp, savedAs: r.savedAs }
      report.summary.wrote = true
      report.say('tech.restored', { stamp, savedAs: r.savedAs }, 'ok')
      return ENGINE_EXIT.ok
    } catch (e) {
      if (!(e instanceof MessageError)) throw e
      report.fail(e.msg)
      return ENGINE_EXIT.error
    }
  }
}
