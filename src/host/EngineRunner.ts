/**
 * Запуск движка дочерним процессом: тот же бинарь Electron в режиме Node (`ELECTRON_RUN_AS_NODE`).
 *
 * Настройки передаются окружением (см. `engine/EngineOptions`), технический вывод идёт в прогон журнала:
 * строки-сообщения движка (`TECH_MARK` + JSON) — кодом, их переводит окно; прочие строки — как есть.
 * Одновременно работает не больше одного прогона записи — за этим следит `SyncService`.
 * Отменяемый прогон (`cancellable`) останавливается строкой `ENGINE_CANCEL` в stdin; не остановился за
 * `CANCEL_GRACE_MS` — процесс движка завершается вместе с дочерними (драйвер окон Windows).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { message, type Message } from '@/shared/messages'
import { ENGINE_CANCEL, TECH_MARK, type JournalRun, type TechLevel } from '@/shared/protocol'
import type { AppPaths } from './AppPaths'
import { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'

/** Итог запуска. */
export interface EngineResult {
  /** Код выхода (−1 — не запустился). */
  code: number
  /** stderr. */
  err: string
}

/** Сколько отменённый прогон может доделывать начатое (закрыть окна Betsy, дописать фишу), мс. */
const CANCEL_GRACE_MS = 30_000

/** Завершает процесс вместе с дочерними (в Windows `kill` дочерние не трогает). */
function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
  else child.kill('SIGKILL')
}

/** Запускает движок. */
export class EngineRunner {
  private readonly paths: AppPaths
  private readonly settings: SettingsStore
  private readonly journal: Journal
  /** Прогоны, которые ещё идут. */
  private readonly running = new Set<ChildProcess>()
  /** Прогон, который можно отменить (`cancel`). */
  private cancellable: ChildProcess | null = null

  constructor(paths: AppPaths, settings: SettingsStore, journal: Journal) {
    this.paths = paths
    this.settings = settings
    this.journal = journal
  }

  /** Идёт ли прогон (выход из программы его дожидается). */
  get active(): boolean {
    return this.running.size > 0
  }

  /** Окружение движка из настроек. */
  private env(extra: Record<string, string>): NodeJS.ProcessEnv {
    const s = this.settings.getSnapshot()
    const projects = s.projects
      .filter((p) => p.name.trim())
      .map((p) => ({ ...p, name: p.name.trim(), sheet: (p.sheet || '').trim(), aliases: (p.aliases || []).map((a) => a.trim()).filter(Boolean) }))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PROJECTS_CFG: JSON.stringify(projects),
      AUTO_PROJECTS: s.autoProjects === false ? '0' : '1',
      ACTIVE_SOURCES: JSON.stringify(this.settings.consumFiles().map((f) => path.basename(f))),
      BACKUP_DAYS: String(s.backupDays),
      RULE: s.rule,
      LINKS: this.paths.linksFile,
      GUARD_OPEN_FILES: s.guardOpenFiles ? '1' : '0',
      ...extra,
    }
    if (s.sheet) env.PROBE_SHEETS = s.sheet
    return env
  }

  /**
   * Просит отменяемый прогон остановиться; не остановился за `CANCEL_GRACE_MS` — завершает его.
   * @returns Был ли такой прогон.
   */
  cancel(): boolean {
    const child = this.cancellable
    if (!child) return false
    child.stdin?.write(`${ENGINE_CANCEL}\n`)
    const timer = setTimeout(() => killTree(child), CANCEL_GRACE_MS)
    child.once('close', () => clearTimeout(timer))
    return true
  }

  /**
   * Запускает `sync.mjs` и ждёт завершения.
   * @param run Прогон журнала, куда идёт технический вывод (без него вывод не сохраняется).
   * @param cancellable Прогон можно отменить (`cancel`).
   */
  run(args: readonly string[], env: Record<string, string> = {}, run?: JournalRun, cancellable = false): Promise<EngineResult> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(this.paths.engine, 'sync.mjs'), ...args], { env: this.env(env), cwd: this.paths.data, windowsHide: true })
      this.running.add(child)
      if (cancellable) this.cancellable = child
      child.stdin?.on('error', () => undefined)
      let err = ''
      const buffers = { out: '', err: '' }
      const emit = (line: string, isErr: boolean) => {
        if (!run || !line.trim()) return
        if (line.startsWith(TECH_MARK)) {
          try {
            const { level, msg } = JSON.parse(line.slice(TECH_MARK.length)) as { level: TechLevel; msg: Message }
            this.journal.runMessage(run, level, msg)
            return
          } catch {
            // не разобралось — строкой как есть
          }
        }
        this.journal.runLine(run, isErr ? Journal.classifyStderr(line) : Journal.classify(line), line.replace(/\s+$/, ''))
      }
      const feed = (chunk: Buffer, isErr: boolean) => {
        const text = chunk.toString()
        if (isErr) err += text
        const key = isErr ? 'err' : 'out'
        const lines = (buffers[key] + text).split('\n')
        buffers[key] = lines.pop() ?? ''
        for (const l of lines) emit(l, isErr)
      }
      child.stdout?.on('data', (c: Buffer) => feed(c, false))
      child.stderr?.on('data', (c: Buffer) => feed(c, true))
      const done = () => {
        this.running.delete(child)
        if (this.cancellable === child) this.cancellable = null
      }
      child.on('error', (e) => {
        this.journal.event('err', message('event.engineNotStarted', { error: e.message }))
        done()
        resolve({ code: -1, err })
      })
      child.on('close', (code) => {
        emit(buffers.out, false)
        emit(buffers.err, true)
        done()
        resolve({ code: code ?? -1, err })
      })
    })
  }
}
