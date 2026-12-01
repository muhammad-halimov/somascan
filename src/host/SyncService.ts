/**
 * Прогоны движка из программы (синхронизация, создание листов, откат) и их состояние для окна и трея.
 *
 * Одновременно — только один прогон (`busy`): два движка, пишущие в одни файлы, испортили бы их.
 * Каждый прогон — запись журнала: движок пишет итог в JSON (`JSON_OUT`), технический вывод идёт в «Подробно».
 * Код выхода 3 — запись отложена (файл открыт в редакторе): Consum попадает в `pending`,
 * и `ConsumWatcher` повторит прогон, когда файлы закроют.
 *
 * Таблицы в Google Drive (`remote`): перед прогоном они скачиваются в локальную копию (с записью — под
 * блокировкой), движок работает с копией, после прогона с записью изменённое выгружается. Таблицу пишет
 * другое устройство или нет связи — Consum попадает в `pending`, прогон повторится при следующей проверке.
 *
 * У рабочих мест с одной таблицей (лаборатория, контроль качества) прогоны — с их таблицей (чтение и миграция
 * таблицы лаборатории, откат): Google Drive у них нет, сетевой диск подключается так же, если таблица на нём недоступна.
 * «Запись» (`writeBetsy`): у лаборатории — прогон с её таблицей и рапортом Betsy, у контроля качества — печать фиши
 * из Betsy без таблиц (`printBetsy`); у цеха «Записи» пока нет. Нажата ещё раз — отмена (`cancelWrite`): движок
 * останавливается на ближайшем шаге, где можно, ещё не запущенный — не запускается.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '@/shared/Store'
import { message, triggerMessage, type Message } from '@/shared/messages'
import { ENGINE_EXIT, isCancellable, runOutcome, type ActionResult, type RunState, type RunSummary, type RunTrigger } from '@/shared/protocol'
import { betsyManual, betsySource, deskFile, deskOf, hasTables, isTableDesk, workplaceTarget, type StorageTarget, type TableDesk } from '@/shared/settings'
import type { BackupFile } from '@/engine/FileGuard'
import type { EngineRunner } from './EngineRunner'
import { backupStamps, exists, resolveBetsyReport } from './files'
import type { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'

/** Сколько меток бэкапов показывать. */
const MAX_STAMPS = 40

/** Начальное состояние. */
const IDLE: RunState = { status: 'idle', busy: null, nextCheckAt: null, lastCheckAt: null, lastRunAt: null, pending: [], cancelling: false, bridge: { syncedAt: null, waiting: false, problem: null, bell: null, bellError: null } }

/** Таблицы в удалённом хранилище (Google Drive, см. `drive/DriveService`). */
export interface RemoteStorage {
  /** Место хранения — удалённое. */
  active(): boolean
  /** Перед прогоном: скачать (с записью — заблокировать). @returns Причина, по которой прогон невозможен. */
  prepare(apply: boolean): Promise<{ msg: Message; retry: boolean } | null>
  /** После прогона с записью: выгрузить изменённое. */
  finish(apply: boolean): Promise<void>
  /** Снять блокировки. */
  release(): Promise<void>
}

/** Сетевой диск: подключается перед работой, если таблицы на нём недоступны. */
export interface NetworkShare {
  /** Место хранения — сетевой диск. */
  active(): boolean
  /** Подключить общую папку (итог — в журнале). */
  mount(): Promise<ActionResult>
}

/** Таблицы прогона: цеха, рабочего места с одной таблицей или никакие (печать из Betsy). */
type RunTables = 'atelier' | 'none' | (BackupFile & { kind: TableDesk })

/** Параметры прогона синхронизации. */
export interface SyncRequest {
  apply: boolean
  /** Только привязать ID (`--migrate`). */
  migrate?: boolean
  trigger: RunTrigger
  /** Только эти Consum (по умолчанию — все). */
  only?: string[]
}

/** Прогоны движка и их состояние. */
export class SyncService extends Store<RunState> {
  /** Consum, которые программа сама записала (ID): путь → «время:размер» после записи. */
  readonly ownWrites = new Map<string, string>()
  private readonly settings: SettingsStore
  private readonly journal: Journal
  private readonly runner: EngineRunner
  /** Удалённое хранилище таблиц (задаёт `HostServices`). */
  remote: RemoteStorage | null = null
  share: NetworkShare | null = null

  constructor(settings: SettingsStore, journal: Journal, runner: EngineRunner) {
    super(IDLE)
    this.settings = settings
    this.journal = journal
    this.runner = runner
  }

  /** Меняет поля состояния. */
  patch(patch: Partial<RunState>): void {
    this.setState((s) => ({ ...s, ...patch }))
  }

  /** Почему прогон невозможен (не найдены файлы) или `null`. Файлы проверяются асинхронно (`./files`). */
  async pathsProblem(): Promise<Message | null> {
    const f = this.settings.files()
    const consums = this.settings.consumFiles()
    const files = [...consums.map((c) => ({ file: c, name: `Consum «${path.basename(c)}»` })), { file: f.sarjele, name: 'Sarjele' }, { file: f.probe, name: 'Probe' }]
    const found = await Promise.all(files.map(({ file }) => (file ? exists(file) : false)))
    const bad = [...(consums.length ? [] : ['Consum']), ...files.filter((_, i) => !found[i]).map(({ name }) => name)]
    return bad.length ? message('event.missingFiles', { files: bad.join(', ') }) : null
  }

  /** Таблица текущего рабочего места с одной таблицей или `null` (цех; у рабочего места без таблиц — тоже). */
  private deskTable(): (BackupFile & { kind: TableDesk }) | null {
    const s = this.settings.getSnapshot()
    const desk = deskOf(s.workplace)
    return desk && isTableDesk(desk) ? { file: deskFile(s, desk), kind: desk } : null
  }

  /** У текущего рабочего места нет таблиц (контроль качества): ни чтения, ни копий, ни отката. */
  private get tableless(): boolean {
    return !hasTables(this.settings.getSnapshot().workplace)
  }

  /**
   * Почему прогон с таблицей рабочего места невозможен (таблица не задана или не найдена) или `null`.
   * Таблица на сетевом диске недоступна — сначала подключается общая папка.
   */
  private async deskProblem(table: BackupFile & { kind: TableDesk }): Promise<Message | null> {
    const missing = message('event.missingFiles', { files: table.file ? path.basename(table.file) : `${table.kind[0]!.toUpperCase()}${table.kind.slice(1)}` })
    if (!table.file) return missing
    return (await this.reachable(table.file, this.settings.getSnapshot().desks[table.kind].target)) ? null : missing
  }

  /** Доступен ли файл или папка: на сетевом диске, если недоступен, общая папка сначала подключается. */
  private async reachable(file: string, target: StorageTarget): Promise<boolean> {
    if (await exists(file)) return true
    if (this.share && target === 'smb') await this.share.mount()
    return exists(file)
  }

  /** Метки бэкапов текущего рабочего места (цех — по Sarjele), новые сверху. */
  async backups(): Promise<string[]> {
    if (this.tableless) return []
    const table = this.deskTable() ?? { file: this.settings.files().sarjele, kind: 'sarjele' as const }
    return table.file ? backupStamps(table, MAX_STAMPS) : []
  }

  /**
   * Готовы ли файлы к чтению (вкладка «Связи», начало слежения): у Google Drive — скачивает свежие таблицы,
   * у сетевого диска — подключает общую папку, если таблицы на ней недоступны (после перезапуска системы
   * подключение без сохранённых учётных данных теряется). У рабочего места с одной таблицей — его таблица.
   * @returns Причина, по которой читать нельзя, или `null`.
   */
  async readyToRead(): Promise<Message | null> {
    if (this.tableless) return null
    const desk = this.deskTable()
    if (desk) return this.deskProblem(desk)
    const remote = this.remote?.active() && !this.getSnapshot().busy ? this.remote : null
    if (remote) {
      const problem = await remote.prepare(false)
      await remote.release()
      if (problem) return problem.msg
    }
    if (this.share?.active() && (await this.pathsProblem())) await this.share.mount()
    return this.pathsProblem()
  }

  /** Один прогон синхронизации по каждому Consum. */
  async syncOnce({ apply, migrate = false, trigger, only }: SyncRequest): Promise<ActionResult> {
    return this.exclusive(trigger, apply, only ?? this.settings.consumFiles(), async () => {
      const s = this.settings.files()
      const pending = new Set(this.getSnapshot().pending)
      let ok = true
      for (const consum of only ?? this.settings.consumFiles()) {
        const { code, summary } = await this.engine(trigger, path.basename(consum), apply, [...(migrate ? ['--migrate'] : []), consum, s.sarjele, s.probe, ...(apply ? ['--apply'] : [])])
        if (summary?.consumAfter) this.ownWrites.set(consum, summary.consumAfter)
        if (code === ENGINE_EXIT.deferred) pending.add(consum)
        else {
          pending.delete(consum)
          if (code !== ENGINE_EXIT.ok) ok = false
        }
      }
      this.patch({ lastRunAt: Date.now(), pending: [...pending] })
      return ok
    })
  }

  /** Создаёт недостающие листы проектов в Sarjele. */
  createSheets(): Promise<ActionResult> {
    return this.exclusive('createSheets', true, [], async () => {
      const s = this.settings.files()
      const { code } = await this.engine('createSheets', null, true, ['--create-sheets', '--apply', this.settings.consumFiles()[0]!, s.sarjele, s.probe])
      return code === ENGINE_EXIT.ok
    })
  }

  /** Откатывает к бэкапу таблицы текущего рабочего места. */
  restore(stamp: string): Promise<ActionResult> {
    if (this.tableless) return Promise.resolve(this.refuse('warn', message('event.noRun')))
    const desk = this.deskTable()
    if (desk) {
      return this.exclusive('restore', true, [], async () => {
        const { code } = await this.engine('restore', path.basename(desk.file), true, ['--restore', stamp, `--${desk.kind}`, desk.file])
        return code === ENGINE_EXIT.ok
      }, desk)
    }
    return this.exclusive('restore', true, [], async () => {
      const s = this.settings.files()
      const { code } = await this.engine('restore', null, true, ['--restore', stamp, s.sarjele, s.probe, ...this.settings.consumFiles()])
      return code === ENGINE_EXIT.ok
    })
  }

  /** Миграция таблицы лаборатории: бюллетень и дата — в свои колонки (`engine/laborator`). */
  migrateLaborator(apply: boolean): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    const table = { file: deskFile(s, 'laborator'), kind: 'laborator' as const }
    const trigger: RunTrigger = apply ? 'migrateWrite' : 'migratePlan'
    return this.exclusive(trigger, apply, [], async () => {
      const { code } = await this.engine(trigger, path.basename(table.file), apply, ['--laborator', '--migrate', table.file, ...(apply ? ['--apply'] : [])])
      return code === ENGINE_EXIT.ok
    }, table)
  }

  /**
   * Чтение таблицы лаборатории (`engine/laborator/LaboratorReader`): последняя запись «Rc decofr.», «Nr.bul.», «Data»
   * и подпись лаборанта — в журнал. Таблица не меняется, копия — в любом случае.
   */
  readLaborator(trigger: RunTrigger): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    const table = { file: deskFile(s, 'laborator'), kind: 'laborator' as const }
    const signature = s.signatures.laborator
    return this.exclusive(trigger, false, [], async () => {
      const { code } = await this.engine(trigger, path.basename(table.file), false, ['--laborator', '--read', table.file], signature ? { SIGNATURE: signature } : {})
      return code === ENGINE_EXIT.ok
    }, table)
  }

  /**
   * «Запись» текущего рабочего места (`canWriteBetsy`; у остальных — предупреждение в журнал): у лаборатории —
   * результат в рапорт Betsy (`writeLabResult`), у контроля качества — печать фиши из Betsy (`printBetsy`).
   */
  writeBetsy(): Promise<ActionResult> {
    const { workplace } = this.settings.getSnapshot()
    if (workplace === 'laborator') return this.writeLabResult()
    if (workplace === 'calitate') return this.printBetsy(true)
    return Promise.resolve(this.refuse('warn', message('betsy.notConfigured')))
  }

  /**
   * Отмена идущей «Записи» или печати из Betsy (`isCancellable`): итог прогона — «Отменено». Повторное нажатие,
   * пока прогон завершается, ничего не делает.
   * @returns `ok: false` — отменять нечего.
   */
  cancelWrite(): ActionResult {
    const { busy, cancelling } = this.getSnapshot()
    if (!isCancellable(busy)) return { ok: false }
    if (!cancelling) {
      this.patch({ cancelling: true })
      this.runner.cancel()
    }
    return { ok: true }
  }

  /** Событие в журнал и неудачный итог. */
  private refuse(level: 'warn' | 'err', error: Message): ActionResult {
    this.journal.event(level, error)
    return { ok: false, error }
  }

  /**
   * Результат лаборатории в рапорт Betsy (`engine/betsy/BetsyWriter`): «Rc decofr.» элемента рапорта из её таблицы —
   * в строку 6 рапорта, с подписью лаборанта. Рапорт — как у проверки в «Хранилище» (`resolveBetsyReport`);
   * на сетевом диске, если он недоступен, общая папка подключается.
   */
  private writeLabResult(): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    const desk = 'laborator'
    const source = betsySource(s, desk)
    if (!source) return Promise.resolve(this.refuse('err', message('betsy.noSource')))
    const table = { file: deskFile(s, desk), kind: desk } as const
    const signature = s.signatures[desk]
    return this.exclusive('betsy', true, [], async () => {
      await this.reachable(source, workplaceTarget(s, desk))
      const found = await resolveBetsyReport(source, betsyManual(s, desk))
      if ('error' in found) {
        this.journal.event('err', found.error)
        return false
      }
      const { code } = await this.engine('betsy', path.basename(found.file), true, [`--${desk}`, '--betsy', '--apply', table.file, found.file], signature ? { SIGNATURE: signature } : {})
      return code === ENGINE_EXIT.ok
    }, table)
  }

  /**
   * Печать фиши выделенного на доске Betsy (`engine/betsy/print/BetsyPrinter`, только Windows) в директорию рапортов
   * контроля качества; `apply: false` — демонстрационно (проверки и шаблон без «Print label»). Таблицы не нужны;
   * директория на сетевом диске недоступна — общая папка подключается.
   */
  printBetsy(apply: boolean): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    if (process.platform !== 'win32') return Promise.resolve(this.refuse('err', message('betsyPrint.windowsOnly')))
    const dir = betsySource(s, 'calitate')
    if (!dir) return Promise.resolve(this.refuse('err', message('betsyPrint.noDir')))
    const trigger: RunTrigger = apply ? 'betsyPrint' : 'betsyPrintPlan'
    return this.exclusive(trigger, apply, [], async () => {
      await this.reachable(dir, workplaceTarget(s, 'calitate'))
      const { code } = await this.engine(trigger, path.basename(dir), apply, ['--calitate', '--print', ...(apply ? ['--apply'] : []), dir])
      return code === ENGINE_EXIT.ok
    }, 'none')
  }

  /**
   * Мост с телефонами (`PhoneBridge`): `fn` выполняется как единственный прогон, `engine` внутри запускает движок
   * (прогон журнала «Бирки с телефонов»).
   * @returns Итог `fn` или `null`, если идёт другой прогон.
   */
  async bridge<T>(fn: (engine: (file: string, args: string[]) => Promise<{ code: number; summary: RunSummary | null }>) => Promise<T>): Promise<T | null> {
    if (this.getSnapshot().busy) return null
    this.patch({ busy: 'bridge' })
    try {
      return await fn((file, args) => this.engine('bridge', file, true, args))
    } finally {
      this.patch({ busy: null })
    }
  }

  /**
   * Выполняет `fn` как единственный прогон; у Google Drive — между скачиванием и выгрузкой.
   * @param consums Consum прогона: если таблицы сейчас недоступны на время (блокировка, связь), они ждут повтора.
   * @param tables Таблицы прогона: цеха, рабочего места с одной таблицей или никакие (печать из Betsy).
   */
  private async exclusive(trigger: RunTrigger, apply: boolean, consums: readonly string[], fn: () => Promise<boolean>, tables: RunTables = 'atelier'): Promise<ActionResult> {
    const remote = tables === 'atelier' && this.remote?.active() ? this.remote : null
    if (!remote && tables !== 'none') {
      const bad = tables === 'atelier' ? await this.pathsProblem() : await this.deskProblem(tables)
      if (bad) {
        this.journal.event('err', bad)
        return { ok: false, error: bad }
      }
    }
    const busy = this.getSnapshot().busy
    if (busy) {
      const error = message('event.busy', { what: triggerMessage(busy) })
      this.journal.event('warn', error)
      return { ok: false, error }
    }
    this.patch({ busy: trigger })
    try {
      if (remote) {
        const problem = await remote.prepare(apply)
        const bad = problem?.msg ?? (await this.pathsProblem())
        if (bad) {
          this.journal.event(problem?.retry ? 'warn' : 'err', bad)
          if (problem?.retry && consums.length) this.patch({ pending: [...new Set([...this.getSnapshot().pending, ...consums])] })
          return { ok: false, error: bad }
        }
      }
      const ok = await fn()
      if (remote) await remote.finish(apply)
      return { ok }
    } finally {
      if (remote) await remote.release()
      this.patch({ busy: null, cancelling: false })
    }
  }

  /** Один запуск движка как прогон журнала: итог из `JSON_OUT`, технический вывод — в прогон. */
  private async engine(trigger: RunTrigger, file: string | null, apply: boolean, args: string[], env: Record<string, string> = {}): Promise<{ code: number; summary: RunSummary | null }> {
    // отменили, пока готовились (сетевой диск, рапорт): движок не запускается
    if (this.getSnapshot().cancelling) {
      this.journal.event('warn', message('run.cancelled', { trigger: triggerMessage(trigger) }))
      return { code: ENGINE_EXIT.cancelled, summary: null }
    }
    const run = this.journal.beginRun(trigger, file, apply)
    const out = path.join(os.tmpdir(), `somasync-run-${process.pid}-${run.id}.json`)
    const result = await this.runner.run(args, { ...env, JSON_OUT: out }, run, isCancellable(trigger))
    const { err } = result
    // не остановился сам после отмены — завершён: тоже «Отменено»
    const code = result.code !== ENGINE_EXIT.ok && this.getSnapshot().cancelling ? ENGINE_EXIT.cancelled : result.code
    let summary: RunSummary | null = null
    try {
      summary = JSON.parse(fs.readFileSync(out, 'utf8')) as RunSummary
      fs.unlinkSync(out)
    } catch {
      // движок упал до записи итога
    }
    if (code !== ENGINE_EXIT.ok && code !== ENGINE_EXIT.deferred && code !== ENGINE_EXIT.cancelled && summary && !summary.error) {
      summary.error = message('event.engineExit', { code })
    }
    if (!summary && code !== ENGINE_EXIT.ok && code !== ENGINE_EXIT.cancelled) {
      const last = err.split('\n').map((l) => l.trim()).filter(Boolean).pop()
      this.journal.event('err', last ? message('error.other', { error: last }) : message('event.engineExit', { code }))
    }
    this.journal.finishRun(run, runOutcome(summary, code), summary)
    return { code, summary }
  }
}
