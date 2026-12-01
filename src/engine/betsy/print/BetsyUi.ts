/**
 * Betsy (BETSY.NET) на экране Windows: окна, меню и отчёты через UI Automation (`WinDriver`), действия — мышью
 * и клавиатурой, как оператор. Betsy только читается и печатает в файл: данные Betsy не меняются.
 *
 *   выделение  строка состояния «Pcs: N» и цвета выделенных ячеек доски (`ppcGridControl`, `BoardColors`);
 *   отчёты     Print → «Reinforcement order» / «Production order»: строки таблицы окна (листая «Page Down»);
 *   шаблон     Print → поле «Label-Layout» → список шаблонов (листая) → нужный;
 *   печать     Print → «Print label» → Preview → File → Export Document ▸ DOCX File → DOCX Export Options → Save As
 *              (полный путь) → «Да» на замену → «Нет» на «открыть файл?» → Preview закрывается.
 *
 * Имена окон, меню и кнопок Betsy, сроки ожидания, паузы и смещения курсора — в `BetsySpec` (как в run.py).
 * Паузы — доля пауз оператора (`SPEED`): Betsy не успевает за мгновенными кликами. Отмена печати проверяется
 * в паузах; уборка окон (Preview, окна экспорта, меню) и всё после «Save» доводятся до конца (`uninterrupted`).
 *
 * РИСК: всё держится на именах окон, меню и кнопок Betsy («Print», «Label-Layout», «Print label», «Export Document»,
 * «DOCX File», «Preview…») и английском интерфейсе Betsy; другая версия или язык Betsy — шаг не находит элемент
 * (ошибка с шагом, окна Betsy — в «Подробно»). Пока идёт печать, мышью и клавиатурой управляет программа.
 * РИСК: «Export Document» открывает подменю только наведением: щелчок по пункту экспортирует в PDF.
 */
import fs from 'node:fs'
import { message, MessageError, type Message } from '@/shared/messages'
import { CancelledError, throwIfCancelled } from '../../Cancel'
import type { BetsyDesk, BetsyReportKind, DeskLog, PrintStep, StatusSelection } from './BetsyDesk'
import { classifyCell } from './BoardColors'
import { BUTTONS, MAIN, OFFSETS, PAGES, PAUSE, PREVIEW, PRINT_MENU, REPORTS, SAVE_AS_NAME, SPEED, WAIT, WINDOWS } from './BetsySpec'
import type { BoardSelection, ReportRow } from './SelectionChecks'
import { WinDriver, WinDriverError, type Rect, type UiElement, type UiQuery, type UiType, type WinInfo } from './windows/WinDriver'

/** Сообщения окнам и ответы диалогов WinAPI. */
const WM_COMMAND = 0x0111
const WM_CLOSE = 0x0010
const IDYES = 6
const IDNO = 7

/** Ячейки доски: поле внутри ячейки и шаг точек снимка, пиксели. */
const CELL_INSET = 3
const CELL_STEP = [4, 3] as const

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Пауза оператора в секундах (с поправкой `SPEED`, не меньше 50 мс). */
const nap = (seconds: number) => sleep(Math.max(50, seconds * SPEED * 1000))

const middle = (r: Rect): [number, number] => [Math.round((r[0] + r[2]) / 2), Math.round((r[1] + r[3]) / 2)]
const midY = (r: Rect) => Math.round((r[1] + r[3]) / 2)
const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
const sized = (r: Rect, min: number) => r[2] - r[0] >= min && r[3] - r[1] >= min

/** «Pcs: 10» в текстах строки состояния. */
function pcsIn(texts: ReadonlyArray<string | null>): StatusSelection | null {
  for (const text of texts) {
    const m = text ? /Pcs:\s*(\d+)/.exec(text) : null
    if (m) return { pcs: Number(m[1]), text: text! }
  }
  return null
}

/** Ошибка шага печати. */
const fail = (msg: Message) => new MessageError(msg)
/** Экспорт в DOCX не удался на шаге. */
const exportFailed = (step: PrintStep) => fail(message('betsyPrint.exportFailed', { step: message(`betsyPrint.step.${step}`) }))

/** Betsy на экране Windows. */
export class BetsyUi implements BetsyDesk {
  private readonly driver: WinDriver
  private readonly log: DeskLog
  private main: { h: number; pid: number; el: number } | null = null
  /** Текст строки состояния, где нашлось «Pcs»: дальше читается он один. */
  private statusEl: number | null = null
  /** Отмена печати: проверяется в паузах (`pause`). */
  private readonly signal: AbortSignal | undefined
  /** Идёт то, что доводится до конца и при отмене (`uninterrupted`): паузы отмену не проверяют. */
  private holding = 0

  constructor(driver: WinDriver, log: DeskLog, signal?: AbortSignal) {
    this.driver = driver
    this.log = log
    this.signal = signal
  }

  /**
   * Запускает драйвер окон (его ход запуска — в «Подробно»).
   * @param signal Отмена печати: действия Betsy прекращаются на ближайшей паузе.
   * @throws {MessageError} Не Windows или драйвер не запустился.
   */
  static async open(log: DeskLog, signal?: AbortSignal): Promise<BetsyUi> {
    return new BetsyUi(await WinDriver.start({ log: (line) => log.detail(`драйвер окон: ${line}`) }), log, signal)
  }

  close(): void {
    this.driver.close()
  }

  /** Забывает найденные элементы (долгое слежение: память драйвера); окна остаются. */
  async forget(): Promise<void> {
    this.statusEl = null
    await this.driver.reset()
  }

  /**
   * Пауза оператора; запрошена отмена — `CancelledError` (кроме `uninterrupted`).
   * @throws {CancelledError}
   */
  private async pause(seconds: number): Promise<void> {
    if (!this.holding) throwIfCancelled(this.signal)
    await nap(seconds)
  }

  /** `fn` до конца и при отмене: уборка окон Betsy, начатое сохранение фиши. */
  private async uninterrupted<T>(fn: () => Promise<T>): Promise<T> {
    this.holding++
    try {
      return await fn()
    } finally {
      this.holding--
    }
  }

  // ---------- окна и элементы ----------

  private get window(): { h: number; pid: number; el: number } {
    if (!this.main) throw fail(message('betsyPrint.notRunning'))
    return this.main
  }

  /** Опрос до результата или срока (ошибки окон — как «ещё нет»; драйвер закрылся — ошибка). */
  private async until<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T | null> {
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

  private windows(): Promise<WinInfo[]> {
    return this.driver.windows(this.window.pid)
  }

  /** Окно Betsy, подходящее под `match`, или `null` за `timeoutMs`; `beatMs` — список окон в «Подробно» с этим шагом. */
  private async findWindow(match: (w: WinInfo) => boolean, timeoutMs: number, beatMs = 0): Promise<WinInfo | null> {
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

  private async gone(h: number, timeoutMs: number): Promise<boolean> {
    return !!(await this.until(async () => !(await this.windows()).some((w) => w.h === h), timeoutMs))
  }

  /** Всплывающие окна Betsy (меню, списки, диалоги) — кроме главного, Preview и теней. */
  private async popups(exclude: readonly number[] = []): Promise<number[]> {
    const roots: number[] = []
    for (const w of await this.windows()) {
      if (w.h === this.window.h || exclude.includes(w.h) || w.title.startsWith(WINDOWS.preview) || w.cls === WINDOWS.shadowClass || !sized(w.rect, OFFSETS.popup)) continue
      const id = await this.driver.root(w.h)
      if (id !== null) roots.push(id)
    }
    return roots
  }

  /** Лежит ли над областью всплывающее окно Betsy (подсказка, меню). */
  private async popupsOver(area: Rect): Promise<boolean> {
    return (await this.windows()).some((w) => w.h !== this.window.h && !w.title.startsWith(WINDOWS.preview) && w.cls !== WINDOWS.shadowClass && sized(w.rect, OFFSETS.popup) && overlaps(w.rect, area))
  }

  /** Первый видимый элемент во всплывающих окнах (или в `where`) за `timeoutMs`. */
  private waitElement(type: UiType, filter: Pick<UiQuery, 'name' | 'prefix'>, timeoutMs: number, where = () => this.popups()): Promise<UiElement | null> {
    return this.until(async () => {
      const roots = await where()
      return roots.length ? (await this.driver.find(roots, { type, ...filter, visible: true, first: true }))[0] : null
    }, timeoutMs)
  }

  /**
   * Элемент главного окна: сначала вширь, не заходя в большие контейнеры (`MAIN.containers`) — быстро; не нашёлся —
   * по всем потомкам.
   */
  private async inMain(query: UiQuery): Promise<UiElement | null> {
    const { el } = this.window
    return (await this.first(el, { ...query, prune: MAIN.containers })) ?? (await this.first(el, query))
  }

  private async first(root: number, query: UiQuery): Promise<UiElement | null> {
    return (await this.driver.find(root, { ...query, first: true }))[0] ?? null
  }

  /** Значение элемента: Value или MSAA, иначе имя. */
  private async valueOf(el: UiElement): Promise<string> {
    const t = await this.driver.texts(el.id)
    return (t.value?.trim() || t.legacyValue?.trim() || t.name).trim()
  }

  private async clickAt([x, y]: readonly [number, number], label: string): Promise<void> {
    await this.driver.move(x, y)
    await this.pause(PAUSE.hover)
    await this.driver.click(x, y)
    await this.pause(PAUSE.click)
    this.log.detail(`клик: ${label} (${x}, ${y})`)
  }

  private click(el: UiElement, label = el.name): Promise<void> {
    return this.clickAt(middle(el.rect), label)
  }

  private async mainRect(): Promise<Rect> {
    const w = (await this.windows()).find((x) => x.h === this.window.h)
    if (!w) throw fail(message('betsyPrint.notRunning'))
    return w.rect
  }

  // ---------- окно Betsy и выделение ----------

  async attach(): Promise<{ title: string; pid: number }> {
    const found = (await this.driver.findWindows(WINDOWS.main))[0]
    if (!found) throw fail(message('betsyPrint.notRunning'))
    const el = await this.driver.root(found.h)
    if (el === null) throw fail(message('betsyPrint.notRunning'))
    if (this.main?.h !== found.h) this.statusEl = null
    this.main = { h: found.h, pid: found.pid, el }
    return { title: found.title, pid: found.pid }
  }

  async preflight(): Promise<void> {
    if (await this.findWindow((w) => w.title.startsWith(WINDOWS.preview), 0)) throw fail(message('betsyPrint.previewOpen'))
    if (await this.findWindow((w) => w.title.endsWith(WINDOWS.exportOptions) || w.title === WINDOWS.exportQuestion, 0)) throw fail(message('betsyPrint.exportOpen'))
  }

  async focus(): Promise<boolean> {
    const ok = await this.driver.foreground(this.window.h)
    this.log.detail(ok ? 'Betsy — на переднем плане' : '! Betsy не вышел на передний план')
    return ok
  }

  async selection(): Promise<StatusSelection | null> {
    if (this.statusEl !== null) {
      const t = await this.driver.texts(this.statusEl).catch(() => null)
      const found = t && pcsIn([t.name, t.value, t.legacyName, t.legacyValue, t.legacyDescription])
      if (found) return found
      this.statusEl = null
    }
    const { el } = this.window
    const bottom = (await this.mainRect())[3]
    // строки состояния может не быть (тексты прямо в окне): поиск только вширь, без медленного по всем потомкам
    const bar = await this.first(el, { type: 'StatusBar', prune: MAIN.containers })
    const texts = await this.driver.find(bar ? bar.id : el, { type: 'Text', ...(bar ? {} : { prune: MAIN.containers }) })
    for (const text of texts) {
      if (text.rect[1] < bottom - MAIN.statusBand) continue
      // имя уже прочитано поиском: «Pcs» в нём — без лишних запросов, иначе — значение и MSAA
      const t = pcsIn([text.name]) ? null : await this.driver.texts(text.id)
      const found = t ? pcsIn([t.name, t.value, t.legacyName, t.legacyValue, t.legacyDescription]) : pcsIn([text.name])
      if (!found) continue
      this.statusEl = text.id
      this.log.detail(`строка состояния: ${found.text}`)
      return found
    }
    return null
  }

  async board(active: boolean): Promise<BoardSelection> {
    const { h } = this.window
    const grid = await this.inMain({ type: 'Table', aid: MAIN.board })
    if (!grid) throw fail(message('betsyPrint.noBoard'))
    const area = grid.rect
    const started = Date.now()
    const cells = (await this.driver.cells(grid.id, 'DataItem'))
      .map((c) => ({ name: c.name, rect: [Math.max(c.rect[0], area[0]) + CELL_INSET, Math.max(c.rect[1], area[1]) + CELL_INSET, Math.min(c.rect[2], area[2]) - CELL_INSET, Math.min(c.rect[3], area[3]) - CELL_INSET] as const }))
      .filter((c) => c.rect[2] - c.rect[0] >= 8 && c.rect[3] - c.rect[1] >= 6)
    if (active) {
      await this.driver.foreground(h).catch(() => false)
      // курсор — сразу к стрелке Print (следующий шаг — её меню), не над доской: подсказка и подсветка ячейки под
      // курсором закрыли бы цвета. Снимок — сразу, как подсказки над доской исчезли: подсказка самой кнопки Print
      // появляется позже
      await this.driver.move(...(await this.printArrow()))
      await this.until(async () => !(await this.popupsOver(area)), WAIT.popupsGone)
      await this.pause(PAUSE.board)
    }
    const samples = await this.driver.colors(area, cells.map((c) => c.rect), CELL_STEP)
    const selected: Array<{ name: string; state: ReturnType<typeof classifyCell>['state'] }> = []
    let covered = 0
    samples.forEach((sample, i) => {
      if (sample.top !== h) {
        covered++
        return
      }
      const color = classifyCell(sample.rgb)
      if (color.selected) selected.push({ name: cells[i]!.name, state: color.state })
    })
    this.log.detail(`доска: ячеек ${cells.length}, выделено ${selected.length}, перекрыто ${covered} (${Date.now() - started} мс)`)
    for (const c of selected) this.log.detail(`выделена: ${c.name.replace(/\s+/g, ' ')} — ${c.state}`)
    return { selected, covered }
  }

  // ---------- меню Print ----------

  /** Стрелка кнопки Print главного окна (у правого края кнопки): её щелчок открывает меню. */
  private async printArrow(): Promise<[number, number]> {
    const button = await this.inMain({ type: 'MenuItem', name: PRINT_MENU.button })
    if (!button) throw fail(message('betsyPrint.noPrint'))
    return [button.rect[2] - OFFSETS.arrow, midY(button.rect)]
  }

  /** Открывает меню Print (стрелка справа на кнопке): пункт «Label-Layout». */
  private async openPrint(): Promise<UiElement> {
    if ((await this.popups()).length) {
      const open = await this.waitElement('MenuItem', { name: PRINT_MENU.labelLayout }, WAIT.glance)
      if (open) return open
    }
    await this.clickAt(await this.printArrow(), 'Print ▾')
    const item = await this.waitElement('MenuItem', { name: PRINT_MENU.labelLayout }, WAIT.menu)
    if (!item) throw fail(message('betsyPrint.menuNotOpened'))
    return item
  }

  /** Поле «Label-Layout» в меню Print (внешнее «Editing control», иначе любое поле). */
  private async labelEdit(timeoutMs: number): Promise<UiElement | null> {
    return (await this.waitElement('Edit', { name: PRINT_MENU.labelEdit }, timeoutMs)) ?? (await this.waitElement('Edit', {}, WAIT.instant))
  }

  /** Поле шаблона и его значение. */
  private async readTemplate(): Promise<{ edit: UiElement; value: string }> {
    const label = await this.openPrint()
    let edit = await this.labelEdit(WAIT.fieldBefore)
    if (!edit) {
      await this.click(label)
      edit = await this.until(() => this.labelEdit(WAIT.instant), WAIT.field)
    }
    if (!edit) throw fail(message('betsyPrint.noLabelField'))
    return { edit, value: await this.valueOf(edit) }
  }

  /** Открытый список шаблонов: таблица с колонкой «Name». */
  private async templateList(): Promise<UiElement | null> {
    for (const root of await this.popups()) {
      for (const table of await this.driver.find(root, { type: 'Table' })) {
        if (await this.first(table.id, { type: 'Header', name: PRINT_MENU.listHeader })) return table
      }
    }
    return null
  }

  /** Строка списка со значением `text` (без «;» на конце). */
  private async listItem(table: UiElement, text: string): Promise<UiElement | null> {
    const items = await this.driver.find(table.id, { type: 'DataItem', visible: true, values: true })
    return items.find((e) => (e.value ?? e.name).replace(/;+$/, '') === text) ?? null
  }

  /** Открывает список шаблонов один раз (открытый не трогается — повторный клик закрыл бы его). */
  private async openTemplateList(edit: UiElement): Promise<UiElement | null> {
    const open = await this.templateList()
    if (open) return open
    const arrow = await this.waitElement('Button', { name: PRINT_MENU.listOpen }, WAIT.glance)
    if (arrow) await this.click(arrow, 'Label-Layout ▾')
    else await this.clickAt([edit.rect[2] - OFFSETS.arrow, midY(edit.rect)], 'Label-Layout ▾ (край поля)')
    const list = await this.until(() => this.templateList(), WAIT.list)
    if (list) return list
    // кнопка стала «Close» — список открыт, ещё грузится
    if (await this.waitElement('Button', { name: PRINT_MENU.listClose }, WAIT.glance)) return this.until(() => this.templateList(), WAIT.list)
    this.log.detail('список не открылся — клик по полю')
    await this.click(edit, 'поле Label-Layout')
    return this.until(() => this.templateList(), WAIT.list)
  }

  async setTemplate(template: string): Promise<void> {
    const current = await this.readTemplate()
    this.log.detail(`шаблон сейчас: ${current.value}`)
    if (current.value === template) return
    const table = await this.openTemplateList(current.edit)
    if (!table) throw fail(message('betsyPrint.templateList'))
    // список длинный и прокручивается: вниз, потом вверх
    let item = await this.listItem(table, template)
    for (const [direction, times] of PAGES.list) {
      for (let k = 0; !item && k < times; k++) {
        const button = await this.first(table.id, { type: 'Button', name: direction, visible: true })
        if (!button) break
        await this.click(button, `список: ${direction}`)
        await this.pause(PAUSE.list)
        item = await this.listItem(table, template)
      }
      if (item) break
    }
    if (!item) {
      const seen = await this.driver.find(table.id, { type: 'DataItem', values: true })
      this.log.detail(`видимые шаблоны: ${seen.map((e) => e.value ?? e.name).join(' | ')}`)
      throw fail(message('betsyPrint.templateNotFound', { template }))
    }
    await this.click(item, 'шаблон')
    // проверка без повторного открытия меню: поле видно, пока меню Print открыто
    const applied = await this.until(async () => {
      const edit = await this.labelEdit(WAIT.instant)
      return edit && (await this.valueOf(edit)) === template
    }, WAIT.applied)
    const value = applied ? template : (await this.readTemplate()).value
    this.log.detail(`шаблон после выбора: ${value}`)
    if (value !== template) throw fail(message('betsyPrint.templateNotApplied', { template }))
  }

  // ---------- отчёты ----------

  async report(kind: BetsyReportKind): Promise<ReportRow[]> {
    const spec = REPORTS[kind]
    await this.openPrint()
    const item = await this.waitElement('MenuItem', { name: spec.menu }, WAIT.reportItem)
    if (!item) throw fail(message('betsyPrint.noMenuItem', { item: spec.menu }))
    await this.click(item, spec.menu)
    const win = await this.findWindow((w) => w.h !== this.window.h && w.title.endsWith(spec.title), WAIT.reportWindow)
    if (!win) throw fail(message('betsyPrint.reportNotOpened', { report: spec.title }))
    this.log.detail(`окно: ${win.title}`)
    const root = await this.driver.root(win.h)
    if (root === null) throw fail(message('betsyPrint.reportNotOpened', { report: spec.title }))
    const rows = new Map<number, Record<string, string>>()
    try {
      const grid = async () => {
        const tables = await this.driver.find(root, { type: 'Table' })
        return (spec.grid ? tables.find((t) => t.aid === spec.grid) : undefined) ?? tables[0] ?? null
      }
      const grab = async (table: UiElement) => {
        for (const cell of await this.driver.find(table.id, { type: 'DataItem', values: true })) {
          const m = /^(.+) row (\d+)$/.exec(cell.name)
          if (!m) continue
          const value = cell.value ?? ''
          const row = rows.get(Number(m[2])) ?? {}
          row[m[1]!] = value === cell.name ? '' : value
          rows.set(Number(m[2]), row)
        }
        return rows.size
      }
      const table = await this.until(async () => {
        const t = await grid()
        return t && (await grab(t)) ? t : null
      }, WAIT.reportRows)
      if (!table) throw fail(message('betsyPrint.reportEmpty', { report: spec.title }))
      for (let k = 0; k < PAGES.report; k++) {
        const down = await this.first(table.id, { type: 'Button', name: BUTTONS.pageDown, visible: true })
        if (!down) break
        const before = rows.size
        await this.click(down, 'Page Down')
        await this.pause(PAUSE.page)
        if ((await grab(table)) === before) break
      }
    } finally {
      await this.closeWindow(win, spec.title)
    }
    const out = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row)
    for (const row of out) this.log.detail(`строка: ${Object.entries(row).map(([k, v]) => `${k}=${v}`).join(' | ')}`)
    return out
  }

  /** Закрывает окно кнопкой «Close», иначе — WM_CLOSE. */
  private async closeWindow(win: WinInfo, label: string): Promise<void> {
    const root = await this.driver.root(win.h).catch(() => null)
    const close = root === null ? null : await this.first(root, { type: 'Button', name: BUTTONS.close, visible: true }).catch(() => null)
    if (close) await this.click(close, `закрыть ${label}`)
    if (await this.gone(win.h, WAIT.closed)) return
    await this.driver.post(win.h, WM_CLOSE)
    await this.gone(win.h, WAIT.closedForced)
  }

  // ---------- печать ----------

  async printDocx(template: string, file: string): Promise<boolean> {
    let printLabel = await this.waitElement('MenuItem', { name: PRINT_MENU.printLabel }, WAIT.printLabel)
    if (!printLabel) {
      await this.openPrint()
      printLabel = await this.waitElement('MenuItem', { name: PRINT_MENU.printLabel }, WAIT.menuAgain)
    }
    if (!printLabel) throw fail(message('betsyPrint.noMenuItem', { item: 'Print label' }))
    this.log.step('printLabel')
    await this.click(printLabel, 'Print label')
    const preview = await this.waitPreview()
    if (!preview) throw fail(message('betsyPrint.noPreview'))
    this.log.detail(`Preview: ${preview.title}`)
    if (!preview.title.includes(template)) this.log.detail('! в заголовке Preview не тот шаблон')
    await this.pause(PAUSE.preview)
    try {
      await this.exportDocx(preview, file)
    } finally {
      // ошибка закрытия не заслоняет ошибку экспорта
      await this.closePreview(preview).catch((e: Error) => this.log.detail(`! Preview: ${e.message}`))
    }
    return this.uninterrupted(() => this.fileReady(file))
  }

  /** Preview после «Print label»; отмена, пока его нет, — он ещё ждётся, чтобы его закрыть. */
  private async waitPreview(): Promise<WinInfo | null> {
    const isPreview = (w: WinInfo) => w.title.startsWith(WINDOWS.preview)
    try {
      return await this.findWindow(isPreview, WAIT.preview, WAIT.beat)
    } catch (e) {
      if (!(e instanceof CancelledError)) throw e
      const late = await this.uninterrupted(() => this.findWindow(isPreview, WAIT.previewLate))
      if (late) await this.closePreview(late)
      throw e
    }
  }

  /** Файл записан: есть и не растёт (до 30 с). */
  private async fileReady(file: string): Promise<boolean> {
    this.log.step('checkFile')
    const size = () => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
    let last = -1
    for (const end = Date.now() + WAIT.fileStable; Date.now() < end; ) {
      const now = size()
      if (now > 0 && now === last) break
      last = now
      await this.pause(PAUSE.file)
    }
    this.log.detail(`файл: ${file} — ${size() > 0 ? `${size()} байт` : 'не создан'}`)
    return size() > 0
  }

  /** Открыто ли окно другого экспорта (не DOCX): отменяет его. */
  private async wrongExport(): Promise<boolean> {
    const w = await this.findWindow((x) => x.title.endsWith(WINDOWS.exportOptions) && x.title !== WINDOWS.docxOptions, 0)
    if (!w) return false
    this.log.detail(`! открылось «${w.title}» — отмена`)
    if (!(await this.clickButton(w.h, BUTTONS.cancel, 'Cancel'))) await this.driver.post(w.h, WM_CLOSE)
    return true
  }

  /** Кнопка окна по имени (без «&»). */
  private async clickButton(h: number, names: readonly string[], label: string): Promise<boolean> {
    const root = await this.driver.root(h)
    if (root === null) return false
    const button = (await this.driver.find(root, { type: 'Button', visible: true })).find((b) => names.includes(b.name.replace(/&/g, '')))
    if (!button) return false
    await this.click(button, label)
    return true
  }

  /** Ответ в диалоге: кнопкой, не закрылся — командой диалогу (WM_COMMAND). */
  private async answer(w: WinInfo, names: readonly string[], command: number, label: string): Promise<boolean> {
    this.log.detail(`окно: «${w.title}» [${w.cls}]`)
    if (!(await this.clickButton(w.h, names, label))) this.log.detail(`кнопки ${names.join('/')} нет`)
    if (await this.gone(w.h, WAIT.closed)) return true
    if (w.cls !== WINDOWS.dialogClass) return false
    this.log.detail('мышь не помогла — WM_COMMAND')
    await this.driver.post(w.h, WM_COMMAND, command)
    return this.gone(w.h, WAIT.closed)
  }

  /** Preview → File → Export Document ▸ DOCX File → OK → Save As → «Да» на замену → «Нет» на «открыть файл?». */
  private async exportDocx(preview: WinInfo, file: string): Promise<void> {
    const previewRoot = await this.driver.root(preview.h)
    const others = () => this.popups([preview.h])

    this.log.step('previewFile')
    await this.driver.foreground(preview.h).catch(() => false)
    await this.pause(PAUSE.focus)
    const fileMenu = await this.until(async () => (previewRoot === null ? null : await this.first(previewRoot, { type: 'MenuItem', name: PREVIEW.file, visible: true })), WAIT.previewMenu)
    if (!fileMenu) throw exportFailed('previewFile')
    await this.click(fileMenu, 'File')

    this.log.step('exportDocx')
    const exportItem = await this.waitElement('MenuItem', { prefix: PREVIEW.exportDocument }, WAIT.menu, others)
    if (!exportItem) throw exportFailed('exportDocx')
    // не щёлкать: щелчок — экспорт в PDF; наведение открывает подменю
    const r = exportItem.rect
    const y = midY(r)
    await this.driver.move(Math.round((r[0] + r[2]) / 2), y)
    await this.pause(PAUSE.move)
    await this.driver.move(r[2] - OFFSETS.submenu, y)
    this.log.detail('навёл на Export Document… (без щелчка)')
    let docx = await this.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenu, others)
    if (!docx) {
      this.log.detail('подменю не открылось — стрелка вправо')
      await this.driver.press('right')
      docx = await this.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenu, others)
    }
    if (!docx) {
      this.log.detail('подменю не открылось — щелчок по стрелке ▸')
      await this.driver.click(r[2] - OFFSETS.submenuArrow, y)
      docx = await this.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenuClick, others)
    }
    if (await this.wrongExport()) throw exportFailed('exportDocx')
    if (!docx) throw exportFailed('exportDocx')
    const d = docx.rect
    await this.driver.move(d[0] + OFFSETS.submenuItem, y)
    await this.pause(PAUSE.move)
    await this.driver.move(d[0] + OFFSETS.submenuItem, midY(d))
    await this.pause(PAUSE.move)
    await this.click(docx, 'DOCX File')

    this.log.step('exportOptions')
    const isOptions = (w: WinInfo) => w.title === WINDOWS.docxOptions
    let options = await this.findWindow(isOptions, WAIT.options)
    if (!options && (await this.wrongExport())) throw exportFailed('exportOptions')
    if (!options) {
      this.log.detail('диалог не открылся — Enter')
      await this.driver.press('enter')
      options = await this.findWindow(isOptions, WAIT.optionsAgain)
    }
    if (!options) throw exportFailed('exportOptions')
    if (!(await this.clickButton(options.h, BUTTONS.ok, 'OK'))) {
      await this.driver.foreground(options.h)
      await this.pause(PAUSE.settle)
      await this.driver.press('enter')
    }
    const saveAs = await this.findWindow((w) => w.cls === WINDOWS.dialogClass && w.title !== WINDOWS.exportQuestion && !w.title.includes(WINDOWS.confirm), WAIT.saveAs)
    if (!saveAs) throw exportFailed('saveAs')

    this.log.step('saveAs')
    this.log.detail(`окно: «${saveAs.title}»`)
    await this.driver.foreground(saveAs.h)
    await this.pause(PAUSE.settle)
    const saveRoot = await this.driver.root(saveAs.h)
    const name = saveRoot === null ? undefined : (await this.driver.find(saveRoot, { type: 'Edit' })).find((e) => e.aid === SAVE_AS_NAME)
    if (!name) throw exportFailed('saveAs')
    await this.click(name, 'поле File name')
    const same = (text: string) => text.trim().toLowerCase() === file.toLowerCase()
    // путь — значением поля: набор клавишами сбивает автодополнение проводника (лишние или потерянные знаки);
    // не вышло — клавишами
    await this.driver.setValue(name.id, file).catch((e: Error) => this.log.detail(`! значение поля: ${e.message}`))
    await this.pause(PAUSE.field)
    let typed = await this.valueOf(name)
    this.log.detail(`в поле: ${typed}`)
    if (!same(typed)) {
      this.log.detail('путь не совпал — набираю клавишами')
      await this.driver.press('control', 'a')
      await this.driver.press('backspace')
      await this.driver.type(file)
      await this.pause(PAUSE.field)
      typed = await this.valueOf(name)
      this.log.detail(`в поле: ${typed}`)
    }
    // в поле не тот путь — «Save» не нажимается: проводник ответил бы «недопустимое имя» или сохранил не туда
    if (!same(typed)) throw fail(message('betsyPrint.saveAsPath', { path: file, typed }))
    if (!(await this.clickButton(saveAs.h, BUTTONS.save, 'Save'))) await this.driver.press('enter')
    // «Save» нажата — Betsy пишет фишу: дальше и при отмене до конца, иначе фиша останется без обработки
    await this.uninterrupted(() => this.afterSave(saveAs))
  }

  /** После «Save»: «Да» на замену файла, «Нет» на «открыть файл?». */
  private async afterSave(saveAs: WinInfo): Promise<void> {
    if (!(await this.gone(saveAs.h, WAIT.saveClosed)) && !(await this.findWindow((w) => w.title.includes(WINDOWS.confirm), 0))) throw exportFailed('saveAs')

    const isConfirm = (w: WinInfo) => w.cls === WINDOWS.dialogClass && w.title.includes(WINDOWS.confirm)
    let next = await this.findWindow((w) => isConfirm(w) || w.title === WINDOWS.exportQuestion, WAIT.exported, WAIT.beatLong)
    if (next && isConfirm(next)) {
      this.log.step('confirmSave')
      if (!(await this.answer(next, BUTTONS.yes, IDYES, 'Yes'))) throw exportFailed('confirmSave')
      next = null
    }

    this.log.step('openQuestion')
    const question = next ?? (await this.findWindow((w) => w.title === WINDOWS.exportQuestion, WAIT.exported, WAIT.beatLong))
    if (!question) this.log.detail('окна Export с вопросом нет')
    else if (!(await this.answer(question, BUTTONS.no, IDNO, 'No'))) throw exportFailed('openQuestion')
  }

  /**
   * Закрывает Preview красным крестиком («Exit»), иначе — WM_CLOSE; сначала — оставшиеся окна экспорта (ошибка,
   * отмена). Доводится до конца и при отмене.
   */
  private closePreview(preview: WinInfo): Promise<void> {
    return this.uninterrupted(async () => {
      this.log.step('closePreview')
      await this.closeExportDialogs()
      await this.closePreviewWindow(preview)
    })
  }

  /** Окна экспорта: «Нет» на «открыть файл?», остальные (DOCX Export Options, Save As, Confirm) — как «Отмена». */
  private async closeExportDialogs(): Promise<void> {
    for (const w of await this.windows().catch((): WinInfo[] => [])) {
      if (w.title === WINDOWS.exportQuestion) await this.answer(w, BUTTONS.no, IDNO, 'No').catch(() => false)
      else if (w.cls === WINDOWS.dialogClass || w.title.endsWith(WINDOWS.exportOptions)) {
        this.log.detail(`закрываю «${w.title}»`)
        await this.driver.post(w.h, WM_CLOSE).catch(() => false)
        await this.pause(PAUSE.settle)
      }
    }
  }

  private async closePreviewWindow(preview: WinInfo): Promise<void> {
    const root = await this.driver.root(preview.h).catch(() => null)
    let exit: UiElement | null = null
    if (root !== null) {
      const buttons = await this.driver.find(root, { type: 'Button', visible: true }).catch((): UiElement[] => [])
      exit = buttons.find((b) => (PREVIEW.exit as readonly string[]).includes(b.name) && b.rect[1] < preview.rect[1] + PREVIEW.exitBand) ?? null
      if (!exit) this.log.detail(`кнопки Preview: ${buttons.slice(0, 40).map((b) => b.name).join(', ')}`)
    }
    if (exit) await this.click(exit, 'Close Preview')
    else await this.driver.post(preview.h, WM_CLOSE)
    if (await this.gone(preview.h, WAIT.previewClosed)) return
    await this.driver.post(preview.h, WM_CLOSE)
    if (!(await this.gone(preview.h, WAIT.previewClosed))) this.log.detail('! Preview не закрылся')
  }

  closePopups(): Promise<void> {
    return this.uninterrupted(async () => {
      for (let k = 0; k < 4; k++) {
        if (!(await this.popups().catch((): number[] => [])).length) return
        await this.driver.press('escape').catch(() => undefined)
        await this.pause(PAUSE.settle)
      }
    })
  }

  async hold(onEscape: () => void): Promise<void> {
    this.driver.onEvent = (event) => {
      if (event === 'escape') onEscape()
    }
    try {
      await this.driver.hold(true)
      this.log.detail('мышь оператора заблокирована до конца записи, Esc — отмена')
    } catch (e) {
      // не вышло (Windows не дал поставить хук) — запись идёт и без блокировки
      if (!(e instanceof WinDriverError) || !this.driver.alive) throw e
      this.log.detail(`! мышь не заблокирована: ${e.message}`)
    }
  }

  async release(): Promise<void> {
    this.driver.onEvent = null
    await this.driver.hold(false)
  }

  async centerCursor(): Promise<void> {
    const [w, h] = await this.driver.screen()
    await this.driver.move(Math.round(w / 2), Math.round(h / 2))
  }
}
