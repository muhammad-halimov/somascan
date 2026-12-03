/**
 * Запуск движка дочерним процессом: тот же бинарь Electron в режиме Node (`ELECTRON_RUN_AS_NODE`).
 *
 * Настройки передаются окружением (`ENGINE_ENV`, разбор — `engine/EngineOptions`), технический вывод идёт в прогон
 * журнала: строки-сообщения движка (`TECH_MARK` + JSON) — кодом, их переводит окно; прочие строки — как есть.
 * Итог прогона движок пишет в JSON (`runJson`: временный файл `JSON_OUT`, после чтения удаляется).
 * Одновременно работает не больше одного прогона записи — за этим следит `SyncService`.
 * Отменяемый прогон (`cancellable`) останавливается строкой `ENGINE_CANCEL` в stdin; не остановился за
 * `CANCEL_GRACE_MS` — процесс движка завершается вместе с дочерними (драйвер окон Windows).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message, type Message } from '@/shared/messages'
import { ENGINE_CANCEL, ENGINE_ENV, ENGINE_EXIT, TECH_MARK, type JournalRun, type TechLevel } from '@/shared/protocol'
import type { AppPaths } from './AppPaths'
import { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'

/** Итог запуска. */
export interface EngineResult {
  /** Код выхода (`ENGINE_EXIT`; `noCode` — не запустился или завершён сигналом). */
  code: number
  /** stderr. */
  err: string
}

/** Итог запуска с итогом прогона из JSON. */
export interface EngineJsonResult<T> extends EngineResult {
  /** Итог прогона или `null`: движок упал до записи итога. */
  json: T | null
}

/** Сколько отменённый прогон может доделывать начатое (закрыть окна Betsy, дописать фишу), мс. */
const CANCEL_GRACE_MS = 30_000

/** Сборка движка в `AppPaths.engine`. */
const ENGINE_ENTRY = 'sync.mjs'

/** Значения переменных-переключателей движка (`AUTO_PROJECTS`, `GUARD_OPEN_FILES`) и `ELECTRON_RUN_AS_NODE`. */
const ON = '1'
const OFF = '0'

/** Читает JSON итога и удаляет файл; нет файла или он не разбирается — `null` (файл тогда остаётся). */
function takeJson<T>(file: string): T | null {
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as T
    fs.unlinkSync(file)
    return json
  } catch {
    return null
  }
}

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
  /** Номер следующего файла итога (`runJson`). */
  private nextJson = 1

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
      ELECTRON_RUN_AS_NODE: ON,
      [ENGINE_ENV.projects]: JSON.stringify(projects),
      [ENGINE_ENV.autoProjects]: s.autoProjects === false ? OFF : ON,
      [ENGINE_ENV.activeSources]: JSON.stringify(this.settings.consumFiles().map((f) => path.basename(f))),
      [ENGINE_ENV.backupDays]: String(s.backupDays),
      [ENGINE_ENV.rule]: s.rule,
      [ENGINE_ENV.links]: this.paths.linksFile,
      [ENGINE_ENV.guardOpenFiles]: s.guardOpenFiles ? ON : OFF,
      ...extra,
    }
    if (s.sheet) env[ENGINE_ENV.probeSheets] = s.sheet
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
   * Запускает движок с итогом в JSON (`JSON_OUT` — временный файл) и читает итог (как `run`).
   * @returns Итог запуска и итог прогона (`null` — движок упал до записи итога).
   */
  async runJson<T>(args: readonly string[], env: Record<string, string> = {}, run?: JournalRun, cancellable = false): Promise<EngineJsonResult<T>> {
    const out = path.join(os.tmpdir(), `somasync-run-${process.pid}-${Date.now()}-${this.nextJson++}.json`)
    const result = await this.run(args, { ...env, [ENGINE_ENV.jsonOut]: out }, run, cancellable)
    return { ...result, json: takeJson<T>(out) }
  }

  /**
   * Запускает движок (`ENGINE_ENTRY`) и ждёт завершения.
   * @param run Прогон журнала, куда идёт технический вывод (без него вывод не сохраняется).
   * @param cancellable Прогон можно отменить (`cancel`).
   */
  private run(args: readonly string[], env: Record<string, string> = {}, run?: JournalRun, cancellable = false): Promise<EngineResult> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(this.paths.engine, ENGINE_ENTRY), ...args], { env: this.env(env), cwd: this.paths.data, windowsHide: true })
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
        resolve({ code: ENGINE_EXIT.noCode, err })
      })
      child.on('close', (code) => {
        emit(buffers.out, false)
        emit(buffers.err, true)
        done()
        resolve({ code: code ?? ENGINE_EXIT.noCode, err })
      })
    })
  }
}
