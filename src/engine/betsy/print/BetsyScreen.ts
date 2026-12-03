/**
 * Betsy на экране Windows — общее для частей `BetsyUi` (выделение, меню Print, отчёты, экспорт в DOCX): главное окно,
 * паузы оператора и отмена, ожидание окон и элементов, щелчки, ответы в диалогах, прокрутка таблиц Betsy. Всё —
 * через драйвер окон (`WinDriver`), мышью и клавиатурой, как оператор.
 *
 *   паузы      доля пауз оператора (`SPEED`): Betsy не успевает за мгновенными кликами. Отмена печати проверяется
 *              в паузах; то, что доводится до конца и при отмене (уборка окон, всё после «Save»), — `uninterrupted`;
 *   прокрутка  Betsy при прокрутке подвисает на несколько секунд: после щелчка по полосе прокрутки ждём, пока видимое
 *              сменится (до `WAIT.scroll`); не сменилось — ошибка, а не «конец таблицы».
 */
import { message, MessageError, type Message } from '@/shared/messages'
import { throwIfCancelled } from '../../Cancel'
import type { DeskLog } from './BetsyDesk'
import { BUTTONS, MAIN, OFFSETS, PAUSE, PAUSE_MIN_MS, POPUP_ESCAPES, SPEED, WAIT, WINDOWS } from './BetsySpec'
import { WinDriver, WinDriverError, type Rect, type UiElement, type UiQuery, type UiType, type WinInfo } from './windows/WinDriver'

/** Сообщения окнам и ответы диалогов WinAPI. */
export const WM_COMMAND = 0x0111
export const WM_CLOSE = 0x0010
export const IDYES = 6
export const IDNO = 7

/** Видимое в таблице Betsy и его ключ (сменился — таблица перелистнута). */
export interface Page<T> {
  key: string
  value: T
}

/** Главное окно Betsy: окно, процесс, корневой элемент. */
interface MainWindow {
  h: number
  pid: number
  el: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Пауза оператора в секундах (с поправкой `SPEED`, не меньше `PAUSE_MIN_MS`). */
const nap = (seconds: number) => sleep(Math.max(PAUSE_MIN_MS, seconds * SPEED * 1000))

/** Середина прямоугольника: по горизонтали, по высоте, точка. */
export const midX = (r: Rect) => Math.round((r[0] + r[2]) / 2)
export const midY = (r: Rect) => Math.round((r[1] + r[3]) / 2)
export const middle = (r: Rect): [number, number] => [midX(r), midY(r)]
/** Пересекаются ли прямоугольники. */
export const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
/** Не меньше `min` пикселей в ширину и в высоту. */
export const sized = (r: Rect, min: number) => r[2] - r[0] >= min && r[3] - r[1] >= min

/** Ошибка шага печати. */
export const fail = (msg: Message) => new MessageError(msg)

/** Betsy на экране: главное окно и действия оператора. */
export class BetsyScreen {
  readonly driver: WinDriver
  readonly log: DeskLog
  /** Отмена печати: проверяется в паузах (`pause`). */
  private readonly signal: AbortSignal | undefined
  private main: MainWindow | null = null
  /** Идёт то, что доводится до конца и при отмене (`uninterrupted`): паузы отмену не проверяют. */
  private holding = 0

  constructor(driver: WinDriver, log: DeskLog, signal?: AbortSignal) {
    this.driver = driver
    this.log = log
    this.signal = signal
  }

  /**
   * Пауза оператора; запрошена отмена — `CancelledError` (кроме `uninterrupted`).
   * @throws {CancelledError}
   */
  async pause(seconds: number): Promise<void> {
    if (!this.holding) throwIfCancelled(this.signal)
    await nap(seconds)
  }

  /** `fn` до конца и при отмене: уборка окон Betsy, начатое сохранение фиши. */
  async uninterrupted<T>(fn: () => Promise<T>): Promise<T> {
    this.holding++
    try {
      return await fn()
    } finally {
      this.holding--
    }
  }

  /** Опрос до результата или срока (ошибки окон — как «ещё нет»; драйвер закрылся — ошибка). */
  async until<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T | null> {
    const end = Date.now() + timeoutMs
    for (;;) {
      try {
        const r = await probe()
        if (r) return r
      } catch (e) {
        if (!(e instanceof WinDriverError) || !this.driver.alive) throw e
      }
      if (Date.now() >= end) return null
      await this.pause(PAUSE.poll)
    }
  }

  // ---------- главное окно ----------

  /**
   * Главное окно Betsy (`attach`).
   * @throws {MessageError} Окно ещё не найдено.
   */
  get window(): MainWindow {
    if (!this.main) throw fail(message('betsyPrint.notRunning'))
    return this.main
  }

  /**
   * Находит главное окно Betsy.
   * @returns Заголовок, процесс и сменилось ли окно (найденное в прежнем окне — не в счёт).
   * @throws {MessageError} Окна BETSY.NET нет.
   */
  async attach(): Promise<{ title: string; pid: number; changed: boolean }> {
    const found = (await this.driver.findWindows(WINDOWS.main))[0]
    if (!found) throw fail(message('betsyPrint.notRunning'))
    const el = await this.driver.root(found.h)
    if (el === null) throw fail(message('betsyPrint.notRunning'))
    const changed = this.main?.h !== found.h
    this.main = { h: found.h, pid: found.pid, el }
    return { title: found.title, pid: found.pid, changed }
  }

  /** Betsy — на передний план. @returns Вышел ли вперёд. */
  async focus(): Promise<boolean> {
    const ok = await this.driver.foreground(this.window.h)
    this.log.detail(ok ? 'Betsy — на переднем плане' : '! Betsy не вышел на передний план')
    return ok
  }

  /** Место главного окна на экране. */
  async mainRect(): Promise<Rect> {
    const w = (await this.windows()).find((x) => x.h === this.window.h)
    if (!w) throw fail(message('betsyPrint.notRunning'))
    return w.rect
  }

  // ---------- окна ----------

  /** Окна Betsy. */
  windows(): Promise<WinInfo[]> {
    return this.driver.windows(this.window.pid)
  }

  /** Окно Betsy, подходящее под `match`, или `null` за `timeoutMs`; `beatMs` — список окон в «Подробно» с этим шагом. */
  async findWindow(match: (w: WinInfo) => boolean, timeoutMs: number, beatMs = 0): Promise<WinInfo | null> {
    let beat = Date.now() + (beatMs || Infinity)
    return this.until(async () => {
      const all = await this.windows()
      if (beatMs && Date.now() > beat) {
        this.log.detail(`…жду. Окна Betsy: ${all.map((w) => `«${w.title}» [${w.cls}]`).join(', ')}`)
        beat = Date.now() + beatMs
      }
      return all.find(match) ?? null
    }, timeoutMs)
  }

  /** Закрылось ли окно за `timeoutMs`. */
  async gone(h: number, timeoutMs: number): Promise<boolean> {
    return !!(await this.until(async () => !(await this.windows()).some((w) => w.h === h), timeoutMs))
  }

  /** Всплывающее окно Betsy (меню, список, диалог, подсказка): не главное, не Preview, не тень, не меньше `popup`. */
  private isPopup(w: WinInfo): boolean {
    return w.h !== this.window.h && !w.title.startsWith(WINDOWS.preview) && w.cls !== WINDOWS.shadowClass && sized(w.rect, OFFSETS.popup)
  }

  /** Корневые элементы всплывающих окон Betsy (кроме `exclude`). */
  async popups(exclude: readonly number[] = []): Promise<number[]> {
    const roots: number[] = []
    for (const w of await this.windows()) {
      if (!this.isPopup(w) || exclude.includes(w.h)) continue
      const id = await this.driver.root(w.h)
      if (id !== null) roots.push(id)
    }
    return roots
  }

  /** Лежит ли над областью всплывающее окно Betsy (подсказка, меню). */
  async popupsOver(area: Rect): Promise<boolean> {
    return (await this.windows()).some((w) => this.isPopup(w) && overlaps(w.rect, area))
  }

  /** Закрывает всплывающие меню (Esc, до `POPUP_ESCAPES` раз); доводится до конца и при отмене. */
  closePopups(): Promise<void> {
    return this.uninterrupted(async () => {
      for (let k = 0; k < POPUP_ESCAPES; k++) {
        if (!(await this.popups().catch((): number[] => [])).length) return
        await this.driver.press('escape').catch(() => undefined)
        await this.pause(PAUSE.settle)
      }
    })
  }

  // ---------- элементы ----------

  /** Первый видимый элемент во всплывающих окнах (или в `where`) за `timeoutMs`. */
  waitElement(type: UiType, filter: Pick<UiQuery, 'name' | 'prefix'>, timeoutMs: number, where = () => this.popups()): Promise<UiElement | null> {
    return this.until(async () => {
      const roots = await where()
      return roots.length ? (await this.driver.find(roots, { type, ...filter, visible: true, first: true }))[0] : null
    }, timeoutMs)
  }

  /**
   * Элемент главного окна: сначала вширь, не заходя в большие контейнеры (`MAIN.containers`) — быстро; не нашёлся —
   * по всем потомкам.
   */
  async inMain(query: UiQuery): Promise<UiElement | null> {
    const { el } = this.window
    return (await this.first(el, { ...query, prune: MAIN.containers })) ?? (await this.first(el, query))
  }

  /** Первый элемент под `root` или `null`. */
  async first(root: number, query: UiQuery): Promise<UiElement | null> {
    return (await this.driver.find(root, { ...query, first: true }))[0] ?? null
  }

  /** Значение элемента: Value или MSAA, иначе имя. */
  async valueOf(el: UiElement): Promise<string> {
    const t = await this.driver.texts(el.id)
    return (t.value?.trim() || t.legacyValue?.trim() || t.name).trim()
  }

  // ---------- щелчки и диалоги ----------

  /** Щелчок в точке: курсор наведён, пауза, щелчок, пауза; `label` — в «Подробно». */
  async clickAt([x, y]: readonly [number, number], label: string): Promise<void> {
    await this.driver.move(x, y)
    await this.pause(PAUSE.hover)
    await this.driver.click(x, y)
    await this.pause(PAUSE.click)
    this.log.detail(`клик: ${label} (${x}, ${y})`)
  }

  /** Щелчок по середине элемента. */
  click(el: UiElement, label = el.name): Promise<void> {
    return this.clickAt(middle(el.rect), label)
  }

  /** Кнопка окна по имени (без «&»); `label` — в «Подробно». @returns Нашлась ли. */
  async clickButton(h: number, names: readonly string[], label = names[0]): Promise<boolean> {
    const root = await this.driver.root(h)
    if (root === null) return false
    const button = (await this.driver.find(root, { type: 'Button', visible: true })).find((b) => names.includes(b.name.replace(/&/g, '')))
    if (!button) return false
    await this.click(button, label)
    return true
  }

  /** Ответ в диалоге: кнопкой, не закрылся — командой диалогу (WM_COMMAND). @returns Закрылся ли. */
  async answer(w: WinInfo, names: readonly string[], command: number, label = names[0]): Promise<boolean> {
    this.log.detail(`окно: «${w.title}» [${w.cls}]`)
    if (!(await this.clickButton(w.h, names, label))) this.log.detail(`кнопки ${names.join('/')} нет`)
    if (await this.gone(w.h, WAIT.closed)) return true
    if (w.cls !== WINDOWS.dialogClass) return false
    this.log.detail('мышь не помогла — WM_COMMAND')
    await this.driver.post(w.h, WM_COMMAND, command)
    return this.gone(w.h, WAIT.closed)
  }

  /** Закрывает окно кнопкой «Close», иначе — WM_CLOSE. */
  async closeWindow(win: WinInfo, label: string): Promise<void> {
    const root = await this.driver.root(win.h).catch(() => null)
    const close = root === null ? null : await this.first(root, { type: 'Button', name: BUTTONS.close, visible: true }).catch(() => null)
    if (close) await this.click(close, `закрыть ${label}`)
    if (await this.gone(win.h, WAIT.closed)) return
    await this.driver.post(win.h, WM_CLOSE)
    await this.gone(win.h, WAIT.closedForced)
  }

  // ---------- прокрутка ----------

  /**
   * Где щёлкать кнопку полосы прокрутки таблицы («Page Down», «Page Up») или `null` — её нет (листать некуда).
   * Кнопка — промежуток между ползунком и стрелкой, он сжимается по мере прокрутки: щелчок — у неподвижного края
   * (у «Page Down» — нижнего, у «Page Up» — верхнего), у узкого промежутка — посередине.
   */
  private async scrollPoint(table: UiElement, button: string): Promise<[number, number] | null> {
    const el = await this.first(table.id, { type: 'Button', name: button, visible: true })
    if (!el) return null
    const edge = Math.min(OFFSETS.scrollEdge, Math.floor((el.rect[3] - el.rect[1]) / 2))
    return [midX(el.rect), button === BUTTONS.pageDown ? el.rect[3] - edge : el.rect[1] + edge]
  }

  /**
   * Листает таблицу Betsy кнопкой полосы прокрутки и ждёт, пока видимое сменится: при прокрутке Betsy подвисает
   * на несколько секунд — видимое опрашивается до `WAIT.scroll`, следующий щелчок — только после смены.
   * @param name Таблица для ошибки: «Planning Board», «Reinforcement Order», «Label-Layout».
   * @param key Ключ видимого сейчас; `read` — видимое и его ключ.
   * @returns Видимое после прокрутки; `null` — кнопки нет, листать некуда.
   * @throws {MessageError} Betsy не перелистнул за `WAIT.scroll` (`betsyPrint.scrollStuck`).
   */
  async scroll<T>(table: UiElement, button: string, name: string, key: string, read: () => Promise<Page<T>>): Promise<Page<T> | null> {
    const at = await this.scrollPoint(table, button)
    if (!at) return null
    const started = Date.now()
    await this.clickAt(at, `${name}: ${button}`)
    const moved = await this.until(async () => {
      const now = await read()
      return now.key !== key ? now : null
    }, WAIT.scroll)
    if (!moved) throw fail(message('betsyPrint.scrollStuck', { table: name, s: WAIT.scroll / 1000 }))
    const ms = Date.now() - started
    if (ms >= WAIT.slowScroll) this.log.detail(`${name}: Betsy перелистнул за ${ms} мс`)
    return moved
  }
}
