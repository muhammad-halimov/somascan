/**
 * Движок синхронизации: одна команда за запуск (`EngineCommand`, таблица `commands`).
 *
 *   sync           прочитать файлы, построить план, напечатать его, с `--apply` — записать (`SyncWriter`)
 *   scan           связи элементов с блоками для вкладки «Связи» → JSON_OUT (`EngineScan` вместо итога прогона)
 *   create-sheets  создать недостающие листы проектов в Sarjele (`SheetCreator`)
 *   restore        откатить файлы к бэкапу (`Restorer`)
 *   bridge         перенести бирки с телефонов из копии Probe в Google Drive в Probe (`ProbeBridge`)
 *   lab-read       последняя запись таблицы лаборатории — в итог, таблица не меняется (`laborator/LaboratorReader`)
 *   betsy-print    печать фиши выделенного на доске Betsy в DOCX с подписями и результатом лаборатории из её таблицы
 *                  (`betsy/print/BetsyPrinter`, только Windows)
 *
 * У каждой команды — что должно быть задано (`USAGE`): не задано — ошибка параметров в итоге. Итог прогона
 * (`RunSummary`) пишется в JSON_OUT и при ошибке. Код выхода (`ENGINE_EXIT`): 0 — готово, 1 — ошибка, 3 — запись
 * отложена (файл открыт в редакторе или занят другим прогоном), 4 — прогон отменён (`Cancel`).
 */
import fs from 'node:fs'
import { message, MessageError, type MessageCode } from '@/shared/messages'
import { ENGINE_EXIT, type EngineScan, type RunSummary } from '@/shared/protocol'
import type { EngineCommand, EngineOptions } from './EngineOptions'
import { BetsyPrinter } from './betsy/print/BetsyPrinter'
import { abortable, CancelledError } from './Cancel'
import { Backups } from './FileGuard'
import { LaboratorReader } from './laborator/LaboratorReader'
import { hasChanges, Planner } from './planning/Planner'
import { ProbeBridge } from './ProbeBridge'
import { Restorer } from './Restorer'
import { consoleSink, RunReport, type TextSink } from './RunReport'
import { SheetCreator } from './SheetCreator'
import { SyncWriter } from './SyncWriter'
import { Workspace } from './Workspace'

/** Версия движка: подставляет сборка (`vite.engine.config.ts`), в проверках не определена. */
declare const __ENGINE_VERSION__: string | undefined
export const ENGINE_VERSION: string = typeof __ENGINE_VERSION__ === 'string' ? __ENGINE_VERSION__ : 'dev'

/** Что должно быть задано у команды. */
interface Usage {
  /** Заданы ли параметры команды. */
  given: (options: EngineOptions) => boolean
  /** Ошибка итога, если не заданы. */
  error: MessageCode
  /** Подсказка «Использование: …» в технический текст (команды с тремя файлами цеха). */
  hint?: boolean
}

/** Три файла цеха: Consum, Sarjele, Probe. */
const ATELIER_FILES: Usage = { given: (o) => !!(o.consum && o.sarjele && o.probe), error: 'error.usage', hint: true }

/** Задана таблица лаборатории. */
const labTable = (o: EngineOptions): boolean => !!o.lab

/** Что должно быть задано у каждой команды. */
const USAGE: Record<EngineCommand, Usage> = {
  sync: ATELIER_FILES,
  scan: ATELIER_FILES,
  'create-sheets': ATELIER_FILES,
  // таблица лаборатории — сама; таблицы цеха сверяет откат (без копий Sarjele и Probe он не выполняется)
  restore: { given: (o) => !o.restore?.lab || labTable(o), error: 'error.labUsage' },
  bridge: { given: (o) => !!(o.copy && o.probe), error: 'error.bridgeUsage' },
  'lab-read': { given: labTable, error: 'error.labUsage' },
  'betsy-print': { given: (o) => !!o.betsyDir, error: 'error.betsyPrintUsage' },
}

/**
 * Команда итога. У `scan` итога нет (в JSON_OUT — `EngineScan` или `{ error }`), а отчёт ведётся как у синхронизации
 * тех же файлов.
 */
const summaryCommand = (command: EngineCommand): RunSummary['command'] => (command === 'scan' ? 'sync' : command)

/** Выполняет одну команду движка. */
export class SyncEngine {
  private readonly options: EngineOptions
  private readonly out: TextSink
  /** Метка прогона (бэкапы). */
  private readonly stamp: string
  /** Отмена прогона (печать из Betsy). */
  private readonly signal: AbortSignal | undefined
  /**
   * Запасной запуск (`--standby`): разрешение главного процесса начать. Печать из Betsy до него готовится
   * (`BetsyPrinter`), остальные команды просто ждут.
   */
  private readonly go: Promise<void> | null
  /** Запасной запуск получил разрешение начать: его итог нужен главному процессу. */
  private allowed = false
  /** Сведения для вкладки «Связи» (`scan`). */
  private scanned: EngineScan | null = null

  /** Прогон каждой команды; параметры уже проверены (`USAGE`). */
  private readonly commands: Record<EngineCommand, (report: RunReport) => Promise<number>> = {
    sync: (report) => this.sync(report),
    scan: (report) => this.scan(report),
    'create-sheets': (report) => new SheetCreator(this.options, report, this.stamp).run(),
    restore: (report) => new Restorer(this.options, report).run(),
    bridge: (report) => new ProbeBridge(this.options, report, this.stamp).run(),
    'lab-read': (report) => {
      const { signature, backupDays } = this.options
      return new LaboratorReader({ file: this.options.lab, signature, backupDays }, report, this.stamp).run()
    },
    'betsy-print': (report) => {
      const { betsyDir, apply, backupDays, signature, atelierSignature, lab, labSignature } = this.options
      const signatures = { inspector: signature, atelier: atelierSignature }
      return new BetsyPrinter({ dir: betsyDir, apply, backupDays, signatures, lab, labSignature, standby: this.go }, report, this.stamp, this.signal).run()
    },
  }

  constructor(options: EngineOptions, out: TextSink = consoleSink, now = new Date(), signal?: AbortSignal, go: Promise<void> | null = null) {
    this.options = options
    this.out = out
    this.stamp = Backups.stamp(now)
    this.signal = signal
    this.go = go
    void go?.then(() => (this.allowed = true))
  }

  /** @returns Код выхода процесса. */
  async run(): Promise<number> {
    const { command, apply } = this.options
    const report = new RunReport(this.out, summaryCommand(command), apply)
    try {
      const usage = USAGE[command]
      if (!usage.given(this.options)) {
        if (usage.hint) this.out.msg('err', message('tech.usage'), 'err')
        report.summary.error = message(usage.error)
        return ENGINE_EXIT.error
      }
      // у `scan` технический текст — не журнал прогона
      if (command !== 'scan') report.say('tech.engine', { version: ENGINE_VERSION })
      // запасной запуск: готовиться заранее умеет только печать из Betsy, остальное до разрешения не начинается
      if (this.go && command !== 'betsy-print') await abortable(this.go, this.signal)
      return await this.commands[command](report)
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
      // запасной запуск, кончившийся до разрешения (отказ, ошибка подготовки), не прогон: его итог никто не прочтёт
      if (!this.go || this.allowed) this.writeJson(command === 'scan' ? (this.scanned ?? { error: report.summary.error }) : report.summary)
    }
  }

  /** Записывает JSON итога, если путь задан. */
  private writeJson(data: unknown): void {
    if (this.options.jsonOut) fs.writeFileSync(this.options.jsonOut, JSON.stringify(data))
  }

  /** Связи элементов с блоками для вкладки «Связи»: файлы не меняются. */
  private async scan(report: RunReport): Promise<number> {
    this.scanned = (await Workspace.load(this.options, report)).scan()
    return ENGINE_EXIT.ok
  }

  /** Синхронизация: план и (с `--apply`) запись. */
  private async sync(report: RunReport): Promise<number> {
    const ws = await Workspace.load(this.options, report)
    report.overview(ws)
    const planner = new Planner(ws)
    const result = planner.build()
    report.plan(ws, result)
    if (!this.options.apply) {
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
}
