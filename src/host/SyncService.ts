/**
 * Прогоны движка из программы (синхронизация, создание листов, откат) и их состояние для окна и трея.
 *
 * Одновременно — только один прогон (`busy`): два движка, пишущие в одни файлы, испортили бы их. У «Записи»
 * рабочего места (`isWriteRun`) — высший приоритет: идёт другой прогон — она не отказывает, а ждёт его конца
 * первой в очереди (`queued`, см. `turn`), слежение ей уступает (`yieldToWrite`: проверка Betsy прерывается).
 * Печать из Betsy начинается быстрее: пока оператор читает вопрос «Напечатать?», её движок уже запущен запасным
 * (`warmPrint`, `EngineRunner.standby`) и нашёл окно Betsy; подтверждённая печать берёт его, отказ — закрывает.
 * Каждый прогон — запись журнала: движок пишет итог в JSON (`EngineRunner.runJson`), технический вывод идёт
 * в «Подробно». Код выхода 3 — запись отложена (файл открыт в редакторе): Consum попадает в `pending`,
 * и `ConsumWatcher` повторит прогон, когда файлы закроют.
 *
 * Таблицы в Google Drive (`remote`): перед прогоном они скачиваются в локальную копию (с записью — под
 * блокировкой), движок работает с копией, после прогона с записью изменённое выгружается. Таблицу пишет
 * другое устройство или нет связи — Consum попадает в `pending`, прогон повторится при следующей проверке.
 *
 * У контроля качества одна таблица — таблица коэффициентов лаборатории: прогоны с ней — чтение последней записи,
 * миграция и откат (Google Drive у неё нет, сетевой диск подключается так же, если таблица на нём недоступна),
 * а «Запись» — печать фиши из Betsy (`printBetsy`, только Windows) с подписями и результатом из этой таблицы.
 * Прогон с окнами Betsy (`drivesBetsy`) убирает окно программы сам (`stepAside`) и возвращает его после.
 *
 * Действия вкладки «Расширенные» (`action`) и «Запись» (`writeBetsy`) выбирают прогон по рабочему месту: у цеха
 * «Записи» пока нет. Нажата ещё раз — отмена (`cancelWrite`): движок останавливается на ближайшем шаге, где можно,
 * ещё не запущенный — не запускается.
 *
 * Состояние меняют прогоны этой службы и намерения других: слежение (`setWatch`), мост с телефонами (`setBridge`),
 * сверка своих записей в Consum (`takeOwnWrite`). Слежению служба сообщает, что начинается «Запись» (`yieldToWrite`).
 */
import path from 'node:path'
import { Store } from '@/shared/Store'
import { message, triggerMessage, type Message, type MessageParam } from '@/shared/messages'
import { drivesBetsy, ENGINE_ENV, ENGINE_EXIT, ENGINE_FLAG, IDLE_RUN_STATE, isCancellable, isWriteRun, runOutcome, type ActionName, type ActionResult, type BridgeState, type RunState, type RunSummary, type RunTrigger } from '@/shared/protocol'
import { betsyDir, canPrintBetsy, canWriteBetsy, DESK_TABLES, deskFile, deskOf, deskOfTable, workplaceTarget, type AppSettings, type Desk, type DeskTable, type StorageTarget } from '@/shared/settings'
import type { BackupFile } from '@/engine/FileGuard'
import type { RemoteProblem } from './drive/DriveService'
import type { EngineRunner } from './EngineRunner'
import { backupStamps, exists } from './files'
import type { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'

/** Сколько меток бэкапов показывать. */
const MAX_STAMPS = 40

/** Рабочее место, чья «Запись» — печать фиши из Betsy: его директория фиш, таблица (лаборатории) и подписи. */
const PRINT_DESK: Desk = 'calitate'

/** Названия таблиц цеха в сообщениях — имена файлов, одинаковые на всех языках. */
const TABLE_NAMES = { consum: 'Consum', sarjele: 'Sarjele', probe: 'Probe' } as const

/** Таблицы в удалённом хранилище (Google Drive, см. `drive/DriveService`). */
export interface RemoteStorage {
  /** Место хранения — удалённое. */
  active(): boolean
  /** Перед прогоном: скачать (с записью — заблокировать). @returns Причина, по которой прогон невозможен. */
  prepare(apply: boolean): Promise<RemoteProblem | null>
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

/** Службы, с которыми работают прогоны (задаёт `HostServices`). */
export interface SyncLinks {
  /** Удалённое хранилище таблиц. */
  remote?: RemoteStorage | null
  /** Сетевой диск. */
  share?: NetworkShare | null
  /**
   * Убирает окно программы на время прогона с окнами Betsy (`drivesBetsy`): клики и клавиши идут по экрану.
   * @returns Вернуть окно.
   */
  stepAside?: () => () => void
}

/** Таблица рабочего места с одной таблицей (у контроля качества — таблица лаборатории): файл и её вид. */
type DeskFile = BackupFile & { kind: DeskTable }

/** Таблицы прогона: цеха, рабочего места с одной таблицей или никакие (печать из Betsy). */
type RunTables = 'atelier' | 'none' | DeskFile

/** Что запустить: файл прогона для журнала (`null` — таблицы цеха), аргументы и окружение движка. */
interface EngineLaunch {
  file: string | null
  args: string[]
  env?: Record<string, string>
}

/** Параметры прогона синхронизации. */
export interface SyncRequest {
  apply: boolean
  /** Только привязать ID (`--migrate`). */
  migrate?: boolean
  trigger: RunTrigger
  /** Только эти Consum (по умолчанию — все). */
  only?: string[]
}

/** Поля состояния, которые меняет слежение (`ConsumWatcher`). */
export type WatchState = Partial<Pick<RunState, 'status' | 'nextCheckAt' | 'lastCheckAt'>>

/** Действие из окна, которое прогон выполняет у рабочего места. */
type ActionRun = () => Promise<ActionResult>

/** Прогоны цеха по действиям вкладки «Расширенные». */
const ATELIER_ACTIONS: Record<ActionName, Omit<SyncRequest, 'only'>> = {
  plan: { apply: false, trigger: 'plan' },
  write: { apply: true, trigger: 'write' },
  'migrate-plan': { apply: false, migrate: true, trigger: 'migratePlan' },
  'migrate-write': { apply: true, migrate: true, trigger: 'migrateWrite' },
}

/** `--apply`, если прогон пишет в файлы. */
const applyFlag = (apply: boolean): string[] => (apply ? [ENGINE_FLAG.apply] : [])

/**
 * Подписи для движка: своя (`SIGNATURE`), цеха (`SIGNATURE_ATELIER`) и лаборанта (`SIGNATURE_LAB`) — две последние
 * только для фиши; не выбранные не передаются.
 */
function signatureEnv(signature: string, atelierSignature = '', labSignature = ''): Record<string, string> {
  const env: Record<string, string> = {}
  if (signature) env[ENGINE_ENV.signature] = signature
  if (atelierSignature) env[ENGINE_ENV.atelierSignature] = atelierSignature
  if (labSignature) env[ENGINE_ENV.labSignature] = labSignature
  return env
}

/** Список через запятую — сообщением (`files.list`): элементы-сообщения окно переводит само. */
const listOf = (items: readonly MessageParam[]): MessageParam =>
  items.length > 1 ? message('files.list', { first: items[0]!, rest: listOf(items.slice(1)) }) : (items[0] ?? '')

/** Прогоны движка и их состояние. */
export class SyncService extends Store<RunState> {
  private readonly settings: SettingsStore
  private readonly journal: Journal
  private readonly runner: EngineRunner
  /** Удалённое хранилище таблиц. */
  private readonly remote: RemoteStorage | null
  /** Сетевой диск. */
  private readonly share: NetworkShare | null
  /** Убирает окно программы на время прогона с окнами Betsy. */
  private readonly stepAside: () => () => void
  /** Consum, которые программа сама записала (ID): путь → «время:размер» после записи. */
  private readonly ownWrites = new Map<string, string>()
  /** «Запись» начинается или встала в очередь (задаёт `HostServices`: слежение уступает ей). */
  yieldToWrite: () => void = () => undefined
  /** Номер запроса на запасной движок печати: устаревший (печать уже началась или не нужна) движок не запускает. */
  private warming = 0

  constructor(settings: SettingsStore, journal: Journal, runner: EngineRunner, links: SyncLinks = {}) {
    super(IDLE_RUN_STATE)
    this.settings = settings
    this.journal = journal
    this.runner = runner
    this.remote = links.remote ?? null
    this.share = links.share ?? null
    this.stepAside = links.stepAside ?? (() => () => undefined)
  }

  /** Меняет поля состояния. */
  private patch(patch: Partial<RunState>): void {
    this.setState((s) => ({ ...s, ...patch }))
  }

  /** Слежение: идёт ли, когда следующая и последняя проверки. */
  setWatch(watch: WatchState): void {
    this.patch(watch)
  }

  /** Мост с телефонами: меняет поля его состояния. */
  setBridge(patch: Partial<BridgeState>): void {
    this.setState((s) => ({ ...s, bridge: { ...s.bridge, ...patch } }))
  }

  /**
   * Записала ли программа сама этот Consum (ID) так, что у него теперь «время:размер» `stamp`; если да — запись
   * забывается: следующее изменение уже от оператора.
   */
  takeOwnWrite(file: string, stamp: string): boolean {
    if (this.ownWrites.get(file) !== stamp) return false
    this.ownWrites.delete(file)
    return true
  }

  /** Почему прогон невозможен (не найдены файлы) или `null`. Файлы проверяются асинхронно (`./files`). */
  private async pathsProblem(): Promise<Message | null> {
    const f = this.settings.files()
    const consums = this.settings.consumFiles()
    const files: Array<{ file: string; name: MessageParam }> = [
      ...consums.map((c) => ({ file: c, name: message('files.consum', { file: path.basename(c) }) })),
      { file: f.sarjele, name: TABLE_NAMES.sarjele },
      { file: f.probe, name: TABLE_NAMES.probe },
    ]
    const found = await Promise.all(files.map(({ file }) => (file ? exists(file) : false)))
    const bad = [...(consums.length ? [] : [TABLE_NAMES.consum]), ...files.filter((_, i) => !found[i]).map(({ name }) => name)]
    return bad.length ? message('event.missingFiles', { files: listOf(bad) }) : null
  }

  /** Таблица рабочего места с одной таблицей в его текущем месте хранения. */
  private tableOf(desk: Desk, s: AppSettings = this.settings.getSnapshot()): DeskFile {
    return { file: deskFile(s, desk), kind: DESK_TABLES[desk] }
  }

  /** Таблица лаборатории (она у контроля качества). */
  private labTable(s?: AppSettings): DeskFile {
    return this.tableOf(deskOfTable('laborator'), s)
  }

  /** Таблица текущего рабочего места с одной таблицей или `null` (цех). */
  private deskTable(): DeskFile | null {
    const s = this.settings.getSnapshot()
    const desk = deskOf(s.workplace)
    return desk ? this.tableOf(desk, s) : null
  }

  /**
   * Почему прогон с таблицей рабочего места невозможен (таблица не задана или не найдена) или `null`.
   * Таблица на сетевом диске недоступна — сначала подключается общая папка.
   */
  private async deskProblem(table: DeskFile): Promise<Message | null> {
    const missing = message('event.missingFiles', { files: table.file ? path.basename(table.file) : message(`files.${table.kind}`) })
    if (!table.file) return missing
    return (await this.reachable(table.file, this.settings.getSnapshot().desks[deskOfTable(table.kind)].target)) ? null : missing
  }

  /** Доступен ли файл или папка: на сетевом диске, если недоступен, общая папка сначала подключается. */
  private async reachable(file: string, target: StorageTarget): Promise<boolean> {
    if (await exists(file)) return true
    if (this.share && target === 'smb') await this.share.mount()
    return exists(file)
  }

  /** Метки бэкапов текущего рабочего места (цех — по Sarjele), новые сверху. */
  async backups(): Promise<string[]> {
    const table = this.deskTable() ?? { file: this.settings.files().sarjele, kind: 'sarjele' as const }
    return table.file ? backupStamps(table, MAX_STAMPS) : []
  }

  /**
   * Готовы ли таблицы цеха к чтению (вкладка «Связи», начало слежения): у Google Drive — скачивает свежие таблицы,
   * у сетевого диска — подключает общую папку, если таблицы на ней недоступны (после перезапуска системы
   * подключение без сохранённых учётных данных теряется).
   * @returns Причина, по которой читать нельзя, или `null`.
   */
  async readyToRead(): Promise<Message | null> {
    const remote = this.remote?.active() && !this.getSnapshot().busy ? this.remote : null
    if (remote) {
      const problem = await remote.prepare(false)
      await remote.release()
      if (problem) return problem.msg
    }
    if (this.share?.active() && (await this.pathsProblem())) await this.share.mount()
    return this.pathsProblem()
  }

  /**
   * Действие вкладки «Расширенные» у текущего рабочего места: у цеха — прогон синхронизации (`ATELIER_ACTIONS`),
   * у контроля качества — чтение последней записи таблицы лаборатории (таблицу программа только читает). Действия,
   * которых у рабочего места нет, — предупреждение в журнал, таблицы цеха не трогаются.
   */
  action(name: ActionName): Promise<ActionResult> {
    const { workplace } = this.settings.getSnapshot()
    if (workplace === 'atelier') return this.syncOnce(ATELIER_ACTIONS[name])
    const desks: Record<Desk, Partial<Record<ActionName, ActionRun>>> = {
      // таблицу лаборатории программа только читает: разовый прогон — чтение последней записи
      calitate: { plan: () => this.readLaborator() },
    }
    const run = desks[workplace][name]
    return run ? run() : Promise.resolve(this.refuse('warn', message('event.noRun')))
  }

  /** Один прогон синхронизации по каждому Consum. */
  async syncOnce({ apply, migrate = false, trigger, only }: SyncRequest): Promise<ActionResult> {
    return this.exclusive(trigger, apply, only ?? this.settings.consumFiles(), async () => {
      const s = this.settings.files()
      const pending = new Set(this.getSnapshot().pending)
      let ok = true
      for (const consum of only ?? this.settings.consumFiles()) {
        const { code, summary } = await this.engine(trigger, path.basename(consum), apply, [...(migrate ? [ENGINE_FLAG.migrate] : []), consum, s.sarjele, s.probe, ...applyFlag(apply)])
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
    return this.runEngine('createSheets', true, () => {
      const s = this.settings.files()
      return { file: null, args: [ENGINE_FLAG.createSheets, ENGINE_FLAG.apply, this.settings.consumFiles()[0]!, s.sarjele, s.probe] }
    })
  }

  /** Откатывает к бэкапу таблицы текущего рабочего места. */
  restore(stamp: string): Promise<ActionResult> {
    const desk = this.deskTable()
    if (desk) return this.runEngine('restore', true, () => ({ file: path.basename(desk.file), args: [ENGINE_FLAG.restore, stamp, ENGINE_FLAG[desk.kind], desk.file] }), desk)
    return this.runEngine('restore', true, () => {
      const s = this.settings.files()
      return { file: null, args: [ENGINE_FLAG.restore, stamp, s.sarjele, s.probe, ...this.settings.consumFiles()] }
    })
  }

  /**
   * Чтение таблицы лаборатории (`engine/laborator/LaboratorReader`, «Расширенные → Прочитать таблицу»): последняя
   * запись «Rc decofr.» (прочность, «Nr.bul.», «Data») и подпись лаборанта — в журнал. Таблица не меняется, копия —
   * в любом случае.
   */
  private readLaborator(): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    const table = this.labTable(s)
    return this.runEngine('plan', false, () => ({ file: path.basename(table.file), args: [ENGINE_FLAG.laborator, ENGINE_FLAG.read, table.file], env: signatureEnv(s.signatures.laborator) }), table)
  }

  /**
   * «Запись» текущего рабочего места (`canWriteBetsy`; у остальных — предупреждение в журнал): у контроля качества —
   * печать фиши из Betsy с подписями и результатом лаборатории (`printBetsy`).
   */
  writeBetsy(): Promise<ActionResult> {
    if (canWriteBetsy(this.settings.getSnapshot().workplace)) return this.printBetsy()
    return Promise.resolve(this.refuse('warn', message('betsy.notConfigured')))
  }

  /**
   * Отмена «Записи» или печати из Betsy (`isCancellable`): идущая — итог прогона «Отменено»; ждущая очереди
   * (`queued`) — снимается с неё и не начинается. Повторное нажатие, пока прогон завершается, ничего не делает.
   * @returns `ok: false` — отменять нечего.
   */
  cancelWrite(): ActionResult {
    const { busy, cancelling, queued } = this.getSnapshot()
    if (queued) {
      this.patch({ queued: null })
      return { ok: true }
    }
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
   * Печать фиши выделенного на доске Betsy (`engine/betsy/print/BetsyPrinter`, только Windows — `canPrintBetsy`)
   * в директорию рапортов контроля качества — с подписями технолога, цеха и лаборанта и результатом лаборатории
   * из её таблицы. Таблица печати не обязательна (не задана или недоступна — фиша без результата, предупреждение):
   * прогон её не требует; директория и таблица на сетевом диске недоступны — общая папка подключается.
   */
  private printBetsy(): Promise<ActionResult> {
    // запрошенный, но ещё не запущенный запасной движок уже не нужен: печать начинается
    this.warming++
    const print = this.printLaunch()
    if (!('dir' in print)) return Promise.resolve(this.refuse('err', print))
    return this.runEngine('betsyPrint', true, async () => {
      await this.reachable(print.dir, print.target)
      if (print.lab) await this.reachable(print.lab, print.target)
      return print.launch
    }, 'none')
  }

  /**
   * Что запускает печать из Betsy: директория фиш и таблица лаборатории с их местом хранения и запуск движка —
   * одинаково для самой печати и для запасного движка (`warmPrint`): иначе печать его не узнает
   * (`EngineRunner.standby`).
   * @returns Почему печатать нельзя (не Windows, директория не задана) — вместо запуска.
   */
  private printLaunch(): { dir: string; lab: string; target: StorageTarget; launch: EngineLaunch } | Message {
    const s = this.settings.getSnapshot()
    if (!canPrintBetsy(process.platform)) return message('betsyPrint.windowsOnly')
    const dir = betsyDir(s, PRINT_DESK)
    if (!dir) return message('betsyPrint.noDir')
    const lab = deskFile(s, PRINT_DESK)
    // подписи фиши (все три — из «Расширенных» Calitate): технолога, цеха (строки «Sef atelier carcase armatura»)
    // и лаборанта (строка результата лаборатории)
    const env = signatureEnv(s.signatures.calitate, s.signatures.atelier, s.signatures.laborator)
    const launch = { file: path.basename(dir), args: [ENGINE_FLAG.print, ENGINE_FLAG.apply, dir, ...(lab ? [lab] : [])], env }
    return { dir, lab, target: workplaceTarget(s, PRINT_DESK), launch }
  }

  /**
   * Печать из Betsy вот-вот начнётся (оператору показан вопрос): её движок запускается заранее и готовится —
   * поднимает драйвер окон, находит окно и элементы Betsy, только читая (`EngineRunner.standby`). Подтверждённая
   * печать возьмёт его, неподтверждённая — закроет (`dropWarm`). Печатать нельзя — ничего не запускается;
   * директория фиш сейчас недоступна — тоже: сетевой диск подключает уже подтверждённая печать, не вопрос.
   */
  warmPrint(): void {
    const print = this.printLaunch()
    if (!('dir' in print)) return
    // идёт другой прогон (или «Запись» уже ждёт очереди): запасной движок читал бы Betsy одновременно с ним
    const { busy, queued } = this.getSnapshot()
    if (busy || queued) return
    const request = ++this.warming
    void exists(print.dir).then(
      (reachable) => {
        if (reachable && request === this.warming) this.runner.standby(print.launch.args, print.launch.env)
      },
      () => undefined,
    )
  }

  /** Запасной движок печати больше не нужен: печать не подтверждена, не началась или уже взяла его. */
  dropWarm(): void {
    this.warming++
    this.runner.dropStandby()
  }

  /**
   * Мост с телефонами (`PhoneBridge`): `fn` выполняется как единственный прогон, `engine` внутри запускает движок
   * (прогон журнала «Бирки с телефонов»).
   * @returns Итог `fn` или `null`, если идёт другой прогон или ждёт «Запись».
   */
  async bridge<T>(fn: (engine: (file: string, args: string[]) => Promise<{ code: number; summary: RunSummary | null }>) => Promise<T>): Promise<T | null> {
    const { busy, queued } = this.getSnapshot()
    if (busy || queued) return null
    this.patch({ busy: 'bridge' })
    try {
      return await fn((file, args) => this.engine('bridge', file, true, args))
    } finally {
      this.patch({ busy: null })
    }
  }

  /**
   * Один запуск движка как единственный прогон (`exclusive`): удачен, если движок завершился с `ENGINE_EXIT.ok`.
   * @param launch Что запустить; вызывается, когда прогон уже начался (подготовка — сетевой диск).
   * @param tables Таблицы прогона (см. `exclusive`).
   */
  private runEngine(trigger: RunTrigger, apply: boolean, launch: () => EngineLaunch | Promise<EngineLaunch>, tables: RunTables = 'atelier'): Promise<ActionResult> {
    return this.exclusive(trigger, apply, [], async () => {
      const what = await launch()
      const { code } = await this.engine(trigger, what.file, apply, what.args, what.env)
      return code === ENGINE_EXIT.ok
    }, tables)
  }

  /**
   * Выполняет `fn` как единственный прогон (очередь — `turn`); у Google Drive — между скачиванием и выгрузкой.
   * Прогон с окнами Betsy (`drivesBetsy`) на это время убирает окно программы.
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
    const refused = await this.turn(trigger)
    if (refused) {
      this.journal.event('warn', refused)
      return { ok: false, error: refused }
    }
    // клики и клавиши прогона идут по экрану: окно программы не должно закрывать Betsy и перехватывать их
    const back = drivesBetsy(trigger) ? this.stepAside() : null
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
      back?.()
    }
  }

  /**
   * Очередь прогонов. Свободно — прогон начинается (`busy`). Занято — обычный прогон не начинается (`event.busy`),
   * а «Запись» (`isWriteRun`) ждёт конца текущего (`queued`; в журнале — после чего начнётся): между ними ничего
   * не начинается — ни прогоны слежения, ни действия, ни мост с телефонами. Снятая с очереди отменой
   * (`cancelWrite`) «Запись» не начинается. Текущий прогон не обрывается: чтение таблицы делает её копию.
   * @returns Почему прогон не начат или `null` — начат.
   */
  private async turn(trigger: RunTrigger): Promise<Message | null> {
    const { busy, queued } = this.getSnapshot()
    const write = isWriteRun(trigger)
    if (write) this.yieldToWrite()
    if (!busy && !queued) {
      this.patch({ busy: trigger })
      return null
    }
    if (!write || queued) return message('event.busy', { what: triggerMessage(queued ?? busy!) })
    this.patch({ queued: trigger })
    this.journal.event('info', message('event.writeQueued', { write: triggerMessage(trigger), what: triggerMessage(busy!) }))
    await this.until((s) => !s.busy || s.queued !== trigger)
    if (this.getSnapshot().queued !== trigger) return message('run.cancelled', { trigger: triggerMessage(trigger) })
    this.patch({ queued: null, busy: trigger })
    return null
  }

  /** Ждёт состояния, для которого `done` — да. */
  private until(done: (s: RunState) => boolean): Promise<void> {
    return new Promise((resolve) => {
      if (done(this.getSnapshot())) return resolve()
      const off = this.subscribe(() => {
        if (!done(this.getSnapshot())) return
        off()
        resolve()
      })
    })
  }

  /** Один запуск движка как прогон журнала: итог из JSON (`EngineRunner.runJson`), технический вывод — в прогон. */
  private async engine(trigger: RunTrigger, file: string | null, apply: boolean, args: string[], env: Record<string, string> = {}): Promise<{ code: number; summary: RunSummary | null }> {
    // отменили, пока готовились (сетевой диск): движок не запускается
    if (this.getSnapshot().cancelling) {
      this.journal.event('warn', message('run.cancelled', { trigger: triggerMessage(trigger) }))
      return { code: ENGINE_EXIT.cancelled, summary: null }
    }
    const run = this.journal.beginRun(trigger, file, apply)
    const result = await this.runner.runJson<RunSummary>(args, env, run, isCancellable(trigger), drivesBetsy(trigger))
    const { err } = result
    // движок упал до записи итога — итога нет
    const summary = result.json
    // не остановился сам после отмены — завершён: тоже «Отменено»
    const code = result.code !== ENGINE_EXIT.ok && this.getSnapshot().cancelling ? ENGINE_EXIT.cancelled : result.code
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
