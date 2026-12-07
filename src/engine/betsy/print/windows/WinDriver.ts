/**
 * Окна Windows из Node: клиент драйвера `DriverScript` (Windows PowerShell + C#), запущенного дочерним процессом.
 * Связь — именованный канал (`\\.\pipe\somasync-betsy-…`): драйвер подключается к нему, когда загружен; stdin
 * драйверу не даётся (Windows PowerShell читал бы его сам), stdout / stderr — ход запуска и ошибки (в «Подробно»).
 * Каждый вызов — строка JSON с номером, ответ ищется по номеру; не ответил за срок — ошибка `WinDriverError`
 * (драйвер завис вместе с окном, которое он опрашивает: такой драйвер закрывают и запускают заново); для печати
 * это ошибка связи с окнами (`DeskLostError`).
 *
 * Драйвер работает только в Windows: в macOS запуск — ошибка `betsyPrint.windowsOnly`.
 *
 * РИСК: Windows PowerShell запускается с `-ExecutionPolicy Bypass`; политика, заданная групповой политикой домена
 * (`AllSigned`), или антивирус могут запретить скрипт — драйвер не запустится (ошибка `betsyPrint.driver` с причиной).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { message, MessageError } from '@/shared/messages'
import { DeskLostError } from '../BetsyDesk'
import { DRIVER_SCRIPT } from './DriverScript'

/** Прямоугольник на экране: слева, сверху, справа, снизу (физические пиксели). */
export type Rect = readonly [number, number, number, number]

/** Окно верхнего уровня. */
export interface WinInfo {
  h: number
  pid: number
  title: string
  cls: string
  rect: Rect
}

/** Элемент UI Automation (номер — в драйвере). */
export interface UiElement {
  id: number
  type: string
  name: string
  aid: string
  rect: Rect
  /** Значение (Value или MSAA) — если просили (`values`); нет — `null`. */
  value?: string | null
}

/** Тексты элемента: имя, Value и MSAA (LegacyIAccessible). */
export interface UiTexts {
  name: string
  value: string | null
  legacyName: string | null
  legacyValue: string | null
  legacyDescription: string | null
  rect: Rect
}

/** Тип элемента UI Automation (как в драйвере). */
export type UiType = 'Button' | 'MenuItem' | 'Menu' | 'Edit' | 'DataItem' | 'DataGrid' | 'Table' | 'Text' | 'StatusBar' | 'Header' | 'HeaderItem' | 'ComboBox' | 'List' | 'ListItem' | 'Window' | 'Pane' | 'Tree'

/** Поиск элементов. */
export interface UiQuery {
  type?: UiType
  /** Имя целиком (условие UI Automation). */
  name?: string
  /** Начало имени. */
  prefix?: string
  aid?: string
  /** Только первый найденный. */
  first?: boolean
  /** Только видимые (больше 2×2 пикселей). */
  visible?: boolean
  /** Со значением (`UiElement.value`). */
  values?: boolean
  /**
   * Искать вширь, не заходя внутрь элементов этих типов (таблицы, списки): не обходит тысячи ячеек доски; ближние
   * к корню — первыми. Без него — поиск UI Automation по всем потомкам.
   */
  prune?: readonly UiType[]
  /**
   * При поиске вширь (`prune`): заходить только в элементы со своим окном Windows (у них есть класс окна: панели,
   * полосы инструментов и прокрутки). Их дети видны все, но кнопки и пункты меню сами не опрашиваются — в главном
   * окне Betsy это ~20 запросов вместо ~120.
   */
  windowed?: boolean
}

/** Основной цвет ячейки и окно верхнего уровня в её середине. */
export interface CellSample {
  rgb: readonly [number, number, number]
  top: number
  /** Сумма всех точек ячейки: та же ли в ней картинка (текст другой, а основной цвет тот же). */
  sum?: number
}

/** Ошибка драйвера (не ответил, упал, ответил ошибкой): связь с окнами не сработала. */
export class WinDriverError extends DeskLostError {
  constructor(text: string) {
    super(text)
    this.name = 'WinDriverError'
  }
}

/** Как запускать драйвер (в проверках — подделка вместо PowerShell); к аргументам добавляется `-Pipe <канал>`. */
export interface WinDriverLaunch {
  command: string
  args: string[]
}

/** Запуск драйвера. */
export interface WinDriverStart {
  /** Своя команда (проверки); по умолчанию — Windows PowerShell со скриптом драйвера. */
  launch?: WinDriverLaunch
  /** Строки stdout / stderr драйвера: ход запуска, ошибки. */
  log?: (line: string) => void
}

/** Событие драйвера без запроса (приходит с ближайшим ответом): Esc оператора, пока мышь заблокирована. */
export type DriverEvent = 'escape'

/** Клавиши: виртуальные коды Windows. */
const KEYS = { escape: 0x1b, enter: 0x0d, right: 0x27, backspace: 0x08, control: 0x11, a: 0x41 } as const
export type Key = keyof typeof KEYS

/** Сколько ждать запуска драйвера (первый — с импортом UI Automation и компиляцией C#), мс. */
const START_TIMEOUT_MS = 120_000
/** Сколько ждать ответа на проверку связи сразу после подключения: канал не работает — сразу ясно, мс. */
const PING_TIMEOUT_MS = 10_000
/** Сколько ждать ответа на вызов; поиск по дереву Betsy (большие таблицы) — дольше, мс. */
const CALL_TIMEOUT_MS = 30_000
const SEARCH_TIMEOUT_MS = 60_000
const SEARCH_OPS: ReadonlySet<string> = new Set(['find', 'cells'])
/** Вызов дольше — в «Подробно» (где тратится время), мс. */
const SLOW_MS = 1500

/** Скрипт драйвера во временной папке (имя — по содержимому) и папка его сборок рядом. */
function driverFiles(): WinDriverLaunch {
  const hash = createHash('sha1').update(DRIVER_SCRIPT).digest('hex').slice(0, 12)
  const script = path.join(os.tmpdir(), `somasync-betsy-driver-${hash}.ps1`)
  if (!fs.existsSync(script)) fs.writeFileSync(script, `\uFEFF${DRIVER_SCRIPT}`, 'utf8')
  const cache = script.replace(/\.ps1$/, '')
  return { command: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Cache', cache] }
}

/** Новый канал связи: именованный канал Windows, в проверках (macOS, Linux) — сокет в папке временных файлов. */
function newPipe(): string {
  const name = `somasync-betsy-${process.pid}-${randomBytes(6).toString('hex')}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`)
}

/** Клиент драйвера окон. */
export class WinDriver {
  private readonly child: ChildProcess
  private readonly socket: net.Socket
  private readonly log: (line: string) => void
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private nextId = 1
  private exited: string | null = null
  /** Получатель событий драйвера (`DriverEvent`). */
  onEvent: ((event: DriverEvent) => void) | null = null

  private constructor(child: ChildProcess, socket: net.Socket, log: (line: string) => void) {
    this.child = child
    this.socket = socket
    this.log = log
    createInterface({ input: socket }).on('line', (line) => this.answer(line))
    const lost = (why: string) => {
      this.exited ??= why
      this.failAll(new WinDriverError(`driver ${this.exited}`))
    }
    socket.on('close', () => lost('disconnected'))
    socket.on('error', () => undefined)
    child.on('exit', (code) => lost(`exit ${code}`))
  }

  /**
   * Запускает драйвер, ждёт, пока он подключится к каналу, и проверяет связь.
   * @throws {MessageError} Не Windows или драйвер не запустился (причина — первая строка его ошибки).
   */
  static async start({ launch, log = () => undefined }: WinDriverStart = {}): Promise<WinDriver> {
    if (!launch && process.platform !== 'win32') throw new MessageError(message('betsyPrint.windowsOnly'))
    const pipe = newPipe()
    const server = net.createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(pipe, resolve)
    })
    const { command, args } = launch ?? driverFiles()
    const child = spawn(command, [...args, '-Pipe', pipe], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let progress = ''
    let failure = ''
    const read = (stream: Readable | null, error: boolean) =>
      stream &&
      createInterface({ input: stream }).on('line', (raw) => {
        const line = raw.trim()
        if (!line) return
        if (error) failure ||= line
        else progress = line
        log(line)
      })
    read(child.stdout, false)
    read(child.stderr, true)
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer in ${START_TIMEOUT_MS / 1000} s`)), START_TIMEOUT_MS)
        const done = () => clearTimeout(timer)
        server.once('connection', (socket) => (done(), resolve(socket)))
        child.once('error', (e) => (done(), reject(e)))
        // stderr дочитывается после выхода: причина — в нём
        child.once('close', (code) => (done(), reject(new Error(`exit ${code}`))))
      })
      const driver = new WinDriver(child, socket, log)
      const started = Date.now()
      try {
        await driver.call('ping', {}, PING_TIMEOUT_MS)
      } catch (e) {
        driver.close()
        throw new Error(`connected, but the pipe does not answer: ${(e as Error).message}`)
      }
      log(`ping ${Date.now() - started} ms`)
      return driver
    } catch (e) {
      child.kill()
      const reason = failure || (progress ? `${(e as Error).message} (${progress})` : (e as Error).message)
      throw new MessageError(message('betsyPrint.driver', { error: reason }))
    } finally {
      server.close()
    }
  }

  /** Работает ли драйвер (не закрыт и не завершился). */
  get alive(): boolean {
    return this.exited === null
  }

  /** Ответ драйвера: находит вызов по номеру. */
  private answer(line: string): void {
    let reply: { id?: number; ok?: boolean; result?: unknown; error?: string; events?: DriverEvent[] }
    try {
      reply = JSON.parse(line) as typeof reply
    } catch {
      return
    }
    for (const event of reply.events ?? []) this.onEvent?.(event)
    const call = reply.id === undefined ? undefined : this.pending.get(reply.id)
    if (!call) return
    this.pending.delete(reply.id!)
    clearTimeout(call.timer)
    if (reply.ok) call.resolve(reply.result)
    else call.reject(new WinDriverError(reply.error ?? 'error'))
  }

  private failAll(error: Error): void {
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(error)
      this.pending.delete(id)
    }
  }

  /**
   * Вызов драйвера; дольше `SLOW_MS` — в журнал драйвера.
   * @throws {WinDriverError} Ошибка, нет ответа за `timeoutMs`, драйвер закрыт.
   */
  call<T>(op: string, args: Record<string, unknown> = {}, timeoutMs = SEARCH_OPS.has(op) ? SEARCH_TIMEOUT_MS : CALL_TIMEOUT_MS): Promise<T> {
    if (this.exited) return Promise.reject(new WinDriverError(`driver ${this.exited}`))
    const id = this.nextId++
    const started = Date.now()
    const took = () => {
      const ms = Date.now() - started
      if (ms > SLOW_MS) this.log(`${op} ${JSON.stringify(args).slice(0, 120)}: ${ms} ms`)
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new WinDriverError(`${op} ${JSON.stringify(args).slice(0, 120)}: no answer in ${timeoutMs / 1000} s`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => (took(), resolve(v as T)),
        reject: (e) => (took(), reject(e)),
        timer,
      })
      this.socket.write(`${JSON.stringify({ id, op, ...args })}\n`)
    })
  }

  /** Видимые окна процесса. */
  windows(pid: number): Promise<WinInfo[]> {
    return this.call('windows', { pid })
  }

  /** Видимые окна любого процесса с заголовком под регулярное выражение. */
  findWindows(pattern: string): Promise<WinInfo[]> {
    return this.call('findWindows', { pattern })
  }

  /** Корневой элемент окна (`null` — окна нет). */
  root(h: number): Promise<number | null> {
    return this.call('root', { h })
  }

  /** Элементы под корнями. */
  find(roots: number | readonly number[], query: UiQuery): Promise<UiElement[]> {
    return this.call('find', { roots: typeof roots === 'number' ? [roots] : roots, ...query })
  }

  /** Все элементы типа под элементом одним запросом: имя и место. */
  async cells(el: number, type: UiType): Promise<Array<{ name: string; rect: Rect }>> {
    const rows = await this.call<Array<[string, number, number, number, number]>>('cells', { el, type })
    return rows.map(([name, ...rect]) => ({ name, rect: rect as unknown as Rect }))
  }

  texts(el: number): Promise<UiTexts> {
    return this.call('texts', { el })
  }

  /** Место элемента сейчас (одним запросом; элемента уже нет — ошибка). */
  rect(el: number): Promise<Rect> {
    return this.call('rect', { el })
  }

  /** Записывает значение (Value) элемента. */
  setValue(el: number, text: string): Promise<void> {
    return this.call('setValue', { el, text })
  }

  move(x: number, y: number): Promise<void> {
    return this.call('move', { x: Math.round(x), y: Math.round(y) })
  }

  click(x: number, y: number): Promise<void> {
    return this.call('click', { x: Math.round(x), y: Math.round(y) })
  }

  /** Размер основного экрана. */
  screen(): Promise<[number, number]> {
    return this.call('screen')
  }

  /** Где курсор. */
  cursor(): Promise<[number, number]> {
    return this.call('cursor')
  }

  /** Сочетание клавиш: нажимаются по порядку, отпускаются в обратном (`press('control', 'a')` — Ctrl+A). */
  press(...chord: Key[]): Promise<void> {
    return this.call('keys', { vk: chord.map((k) => KEYS[k]) })
  }

  /** Набирает текст знаками Юникода (раскладка клавиатуры не важна). */
  type(text: string): Promise<void> {
    return this.call('type', { text })
  }

  foreground(h: number): Promise<boolean> {
    return this.call('foreground', { h })
  }

  /** Сообщение окну (WM_CLOSE, WM_COMMAND). */
  post(h: number, msg: number, w = 0, l = 0): Promise<boolean> {
    return this.call('post', { h, msg, w, l })
  }

  /** Основной цвет ячеек на снимке области (точки через `step`) и окно в середине каждой. */
  colors(area: Rect, cells: readonly Rect[], step: readonly [number, number]): Promise<CellSample[]> {
    return this.call('colors', { area, cells, step })
  }

  /**
   * Блокирует (`on`) или отпускает мышь оператора: его движения и клики не доходят до окон, клики программы —
   * доходят; Esc оператора — событие `escape`. Драйвер закрылся — Windows отпускает мышь сам.
   */
  hold(on: boolean): Promise<void> {
    return this.call('hold', { on })
  }

  /** Забыть найденные элементы (корневые элементы окон остаются). */
  reset(): Promise<void> {
    return this.call('reset')
  }

  /** Закрывает драйвер. */
  close(): void {
    this.failAll(new WinDriverError('driver closed'))
    this.exited ??= 'closed'
    this.socket.destroy()
    try {
      this.child.kill()
    } catch {
      // уже завершился
    }
  }
}
