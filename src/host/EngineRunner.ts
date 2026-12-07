/**
 * Запуск движка дочерним процессом: тот же бинарь Electron в режиме Node (`ELECTRON_RUN_AS_NODE`).
 *
 * Настройки передаются окружением (`ENGINE_ENV`, разбор — `engine/EngineOptions`), технический вывод идёт в прогон
 * журнала: строки-сообщения движка (`TECH_MARK` + JSON) — кодом, их переводит окно; прочие строки — как есть.
 * Итог прогона движок пишет в JSON (`runJson`: временный файл `JSON_OUT`, после чтения удаляется).
 * Одновременно работает не больше одного прогона записи — за этим следит `SyncService`.
 * Отменяемый прогон (`cancellable`) останавливается строкой `ENGINE_CANCEL` в stdin; не остановился за
 * `CANCEL_GRACE_MS` — процесс движка завершается вместе с дочерними (драйвер окон Windows).
 *
 * Запасной движок (`standby`): печать из Betsy начинается с системного вопроса «Напечатать?», и пока оператор его
 * читает, движок уже запущен с `ENGINE_FLAG.standby` — поднял драйвер окон, нашёл окно и элементы Betsy (только
 * читая) и ждёт. Подтверждённая печать с теми же аргументами и окружением берёт его (`runJson`): строка `ENGINE_GO`
 * в stdin, движок отвечает `ENGINE_GO_ACK`, накопленный вывод уходит в прогон журнала. Не подошёл, завершился или
 * не ответил за `GO_ACK_MS` — закрывается, движок запускается как обычно. Запасной движок — не прогон: выход
 * из программы его не ждёт (`active`), а закрывает (`dropStandby`); закрытый stdin он сам считает отменой.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message, type Message } from '@/shared/messages'
import { ENGINE_CANCEL, ENGINE_ENV, ENGINE_EXIT, ENGINE_FLAG, ENGINE_GO, ENGINE_GO_ACK, TECH_MARK, type JournalRun, type TechLevel } from '@/shared/protocol'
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

/** Сколько ждать, что запасной движок принял `ENGINE_GO` (он может ещё только запускаться), мс. */
export const GO_ACK_MS = 5000

/** Сколько ждать завершения запасного движка, который не принял запуск, прежде чем запускать обычный, мс. */
const DISCARD_WAIT_MS = 3000

/** Сколько строк вывода запасного движка копить до прогона. */
const MAX_BACKLOG = 500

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

/** Получатель строк вывода движка. */
type LineSink = (line: string, isErr: boolean) => void

/** Процесс движка: вывод построчно — получателю; пока получателя нет (запасной движок), копится. */
class EngineProcess {
  readonly child: ChildProcess
  /** stderr целиком. */
  err = ''
  /** Завершился (код — в `closed`). */
  exited = false
  /** Код выхода (`noCode` — не запустился или завершён сигналом). */
  readonly closed: Promise<number>
  /** Движок принял `ENGINE_GO` (строка `ENGINE_GO_ACK`). */
  readonly acknowledged: Promise<void>
  /** Не запустился: ошибка `spawn`. */
  failure: Error | null = null
  private readonly backlog: Array<[line: string, isErr: boolean]> = []
  private sink: LineSink | null = null

  constructor(child: ChildProcess) {
    this.child = child
    child.stdin?.on('error', () => undefined)
    const buffers = { out: '', err: '' }
    let acknowledge: () => void = () => undefined
    this.acknowledged = new Promise((resolve) => (acknowledge = resolve))
    const emit = (line: string, isErr: boolean) => {
      // подтверждение запасного запуска — главному процессу, не в журнал
      if (!isErr && line.trim() === ENGINE_GO_ACK) return acknowledge()
      if (this.sink) this.sink(line, isErr)
      else if (this.backlog.length < MAX_BACKLOG) this.backlog.push([line, isErr])
    }
    const feed = (chunk: Buffer, isErr: boolean) => {
      const text = chunk.toString()
      if (isErr) this.err += text
      const key = isErr ? 'err' : 'out'
      const lines = (buffers[key] + text).split('\n')
      buffers[key] = lines.pop() ?? ''
      for (const l of lines) emit(l, isErr)
    }
    child.stdout?.on('data', (c: Buffer) => feed(c, false))
    child.stderr?.on('data', (c: Buffer) => feed(c, true))
    this.closed = new Promise((resolve) => {
      const done = (code: number) => {
        if (this.exited) return
        this.exited = true
        emit(buffers.out, false)
        emit(buffers.err, true)
        resolve(code)
      }
      child.on('error', (e) => {
        this.failure = e
        done(ENGINE_EXIT.noCode)
      })
      child.on('close', (code) => done(code ?? ENGINE_EXIT.noCode))
    })
  }

  /** Вывод — получателю: сначала накопленное. */
  listen(sink: LineSink): void {
    for (const [line, isErr] of this.backlog.splice(0)) sink(line, isErr)
    this.sink = sink
  }
}

/** Запасной движок: с чем запущен (аргументы и окружение прогона) и куда пишет итог. */
interface Standby {
  key: string
  out: string
  engine: EngineProcess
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
  /** Отмена запрошена у прогона, который можно отменить (и пока он ещё берёт запасной движок). */
  private cancelRequested = false
  /** Номер следующего файла итога (`runJson`). */
  private nextJson = 1
  /** Запасной движок (`standby`) или `null`. */
  private spare: Standby | null = null

  constructor(paths: AppPaths, settings: SettingsStore, journal: Journal) {
    this.paths = paths
    this.settings = settings
    this.journal = journal
  }

  /** Идёт ли прогон (выход из программы его дожидается); запасной движок — не прогон. */
  get active(): boolean {
    return this.running.size > 0
  }

  /** Окружение прогона из настроек (без окружения программы). */
  private runEnv(extra: Record<string, string>): Record<string, string> {
    const s = this.settings.getSnapshot()
    const projects = s.projects
      .filter((p) => p.name.trim())
      .map((p) => ({ ...p, name: p.name.trim(), sheet: (p.sheet || '').trim(), aliases: (p.aliases || []).map((a) => a.trim()).filter(Boolean) }))
    return {
      ELECTRON_RUN_AS_NODE: ON,
      [ENGINE_ENV.projects]: JSON.stringify(projects),
      [ENGINE_ENV.autoProjects]: s.autoProjects === false ? OFF : ON,
      [ENGINE_ENV.activeSources]: JSON.stringify(this.settings.consumFiles().map((f) => path.basename(f))),
      [ENGINE_ENV.backupDays]: String(s.backupDays),
      [ENGINE_ENV.rule]: s.rule,
      [ENGINE_ENV.links]: this.paths.linksFile,
      [ENGINE_ENV.guardOpenFiles]: s.guardOpenFiles ? ON : OFF,
      ...(s.sheet ? { [ENGINE_ENV.probeSheets]: s.sheet } : {}),
      ...extra,
    }
  }

  /** Новый файл итога прогона. */
  private nextOut(): string {
    return path.join(os.tmpdir(), `somasync-run-${process.pid}-${Date.now()}-${this.nextJson++}.json`)
  }

  /** Запускает процесс движка (`ENGINE_ENTRY`). */
  private launch(args: readonly string[], env: Record<string, string>): EngineProcess {
    return new EngineProcess(spawn(process.execPath, [path.join(this.paths.engine, ENGINE_ENTRY), ...args], { env: { ...process.env, ...this.runEnv(env) }, cwd: this.paths.data, windowsHide: true }))
  }

  /** Ключ запуска: аргументы и окружение прогона (без файла итога) — запасной движок годится только такому же прогону. */
  private keyOf(args: readonly string[], env: Record<string, string>): string {
    return JSON.stringify([args, this.runEnv(env)])
  }

  /**
   * Запускает движок заранее (`ENGINE_FLAG.standby`): он готовится и ждёт `ENGINE_GO`. Прогон с теми же аргументами
   * и окружением возьмёт его (`runJson`). Такой уже ждёт — остаётся, другой — заменяется.
   */
  standby(args: readonly string[], env: Record<string, string> = {}): void {
    const key = this.keyOf(args, env)
    if (this.spare && this.spare.key === key && !this.spare.engine.exited) return
    this.dropStandby()
    const out = this.nextOut()
    this.spare = { key, out, engine: this.launch([...args, ENGINE_FLAG.standby], { ...env, [ENGINE_ENV.jsonOut]: out }) }
  }

  /** Закрывает запасной движок, если прогон его не взял (запись не подтверждена, выход из программы). */
  dropStandby(): void {
    const spare = this.spare
    this.spare = null
    if (spare) this.discard(spare)
  }

  /** Завершает запасной движок (с драйвером окон) и убирает его файл итога. */
  private discard({ engine, out }: Standby): void {
    if (!engine.exited) killTree(engine.child)
    void engine.closed.then(() => fs.rm(out, { force: true }, () => undefined))
  }

  /** Запасной движок для этого прогона или `null`; не подходящий (другие параметры, завершился) закрывается. */
  private takeStandby(args: readonly string[], env: Record<string, string>): Standby | null {
    const spare = this.spare
    this.spare = null
    if (!spare) return null
    if (spare.key === this.keyOf(args, env) && !spare.engine.exited) return spare
    this.discard(spare)
    return null
  }

  /**
   * Просит отменяемый прогон остановиться; не остановился за `CANCEL_GRACE_MS` — завершает его.
   * @returns Был ли такой прогон.
   */
  cancel(): boolean {
    const child = this.cancellable
    if (!child) return false
    this.cancelRequested = true
    child.stdin?.write(`${ENGINE_CANCEL}\n`)
    const timer = setTimeout(() => killTree(child), CANCEL_GRACE_MS)
    child.once('close', () => clearTimeout(timer))
    return true
  }

  /**
   * Запускает движок с итогом в JSON (`JSON_OUT` — временный файл), ждёт завершения и читает итог.
   * @param run Прогон журнала, куда идёт технический вывод (без него вывод не сохраняется).
   * @param cancellable Прогон можно отменить (`cancel`).
   * @param spare Прогон может взять запасной движок (`standby`): подходит — берёт, не подходит — закрывает его.
   * @returns Итог запуска и итог прогона (`null` — движок упал до записи итога).
   */
  async runJson<T>(args: readonly string[], env: Record<string, string> = {}, run?: JournalRun, cancellable = false, spare = false): Promise<EngineJsonResult<T>> {
    if (cancellable) this.cancelRequested = false
    const ready = spare ? this.takeStandby(args, env) : null
    if (ready) {
      const result = await this.adopt(ready, run, cancellable)
      if (result) return { ...result, json: takeJson<T>(ready.out) }
      // запасной движок не принял запуск: как обычно — если за это время прогон не отменили
      if (cancellable && this.cancelRequested) return { code: ENGINE_EXIT.cancelled, err: '', json: null }
    }
    const out = this.nextOut()
    const result = await this.attend(this.launch(args, { ...env, [ENGINE_ENV.jsonOut]: out }), run, cancellable)
    return { ...result, json: takeJson<T>(out) }
  }

  /** Прогон начался в этом процессе. */
  private begin(child: ChildProcess, cancellable: boolean): void {
    this.running.add(child)
    if (cancellable) this.cancellable = child
  }

  /** Прогон в этом процессе закончился. */
  private end(child: ChildProcess): void {
    this.running.delete(child)
    if (this.cancellable === child) this.cancellable = null
  }

  /** Получатель строк вывода: сообщения движка (`TECH_MARK`) — кодом, прочее — как есть. */
  private sinkOf(run: JournalRun | undefined): LineSink {
    return (line, isErr) => {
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
  }

  /** Прогон идёт в этом процессе: вывод — в прогон журнала, до завершения процесса. */
  private async attend(engine: EngineProcess, run: JournalRun | undefined, cancellable: boolean): Promise<EngineResult> {
    const { child } = engine
    this.begin(child, cancellable)
    engine.listen(this.sinkOf(run))
    const code = await engine.closed
    this.end(child)
    if (engine.failure) this.journal.event('err', message('event.engineNotStarted', { error: engine.failure.message }))
    return { code, err: engine.err }
  }

  /**
   * Прогон берёт запасной движок: `ENGINE_GO`, и когда движок его принял (`ENGINE_GO_ACK`) — накопленный вывод
   * в прогон и дальше как обычный запуск.
   * @returns Итог или `null` — движок завершился или не ответил за `GO_ACK_MS`: закрыт, запускать как обычно.
   */
  private async adopt({ engine, out }: Standby, run: JournalRun | undefined, cancellable: boolean): Promise<EngineResult | null> {
    const { child } = engine
    this.begin(child, cancellable)
    child.stdin?.write(`${ENGINE_GO}\n`)
    let timer: ReturnType<typeof setTimeout> | undefined
    const accepted = await Promise.race([
      engine.acknowledged.then(() => true),
      engine.closed.then(() => false),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), GO_ACK_MS))),
    ])
    clearTimeout(timer)
    if (accepted) return this.attend(engine, run, cancellable)
    // «начинай» могло остаться у него в stdin: следом — отмена (прочтёт обе — не начнёт), и обычный движок запускается,
    // только когда этот завершился: двух движков с мышью и окнами Betsy быть не должно
    child.stdin?.write(`${ENGINE_CANCEL}\n`)
    this.discard({ key: '', engine, out })
    await Promise.race([engine.closed, new Promise((resolve) => setTimeout(resolve, DISCARD_WAIT_MS).unref())])
    this.end(child)
    return null
  }
}
