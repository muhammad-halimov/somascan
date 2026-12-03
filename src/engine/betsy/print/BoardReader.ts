/**
 * Выделенное в Betsy: строка состояния «Pcs: N» и цвета выделенных ячеек доски (`ppcGridControl`, `BoardColors`).
 *
 *   строка состояния  ищется внизу главного окна (`MAIN.statusBand`); текст, где нашлось «Pcs», дальше читается
 *                     он один (до смены окна Betsy или `forget`);
 *   доска             снимок цветов ячеек; при печати Betsy выводится вперёд, курсор уводится к стрелке Print,
 *                     а выделено больше, чем видно, — доска листается кнопками полосы прокрутки («Page Down» /
 *                     «Page Up») и возвращается, где была; слежение смотрит только видимое и мышь не трогает.
 *
 * Betsy при прокрутке подвисает и дорисовывает доску позже, чем отвечает: после щелчка ждём, пока сменится картинка,
 * затем — пока два снимка подряд не совпадут.
 */
import { message, MessageError } from '@/shared/messages'
import type { StatusSelection } from './BetsyDesk'
import { fail, type BetsyScreen } from './BetsyScreen'
import { BOARD_CELL, BUTTONS, MAIN, PAGES, PAUSE, STATUS_PCS, WAIT } from './BetsySpec'
import { classifyCell, type CellState } from './BoardColors'
import type { PrintMenu } from './PrintMenu'
import type { BoardSelection } from './SelectionChecks'
import type { CellSample, Rect, UiElement, UiTexts } from './windows/WinDriver'

/** Сколько ячеек с неузнанным цветом показывать в «Подробно». */
const BOARD_ODD_SHOWN = 8

/** Ячейка доски на экране: имя («12/2/2026 row 56») и где снимать цвет. */
interface BoardCellPlace {
  name: string
  rect: Rect
}

/** Ячейка доски по снимку: состояние по цвету, выделена ли, перекрыта ли другим окном (цвет не виден). */
interface BoardCell {
  state: CellState
  selected: boolean
  covered: boolean
}

/** Насколько ясно видна ячейка: перекрыта < не выделена < выделена, цвет не узнан < выделена и узнана. */
const cellRank = (c: BoardCell) => (c.covered ? 0 : !c.selected ? 1 : c.state === 'unknown' ? 2 : 3)

/** Выделенные ячейки: имя и снимок. */
const selectedOf = (seen: ReadonlyMap<string, BoardCell>) => [...seen.entries()].filter(([, c]) => c.selected)

/**
 * Одна ли картинка на двух снимках одних и тех же мест (`h` — окно Betsy): места, закрытые другим окном (подсказкой,
 * тенью) хоть на одном, не в счёт — уход подсказки картинку доски не меняет.
 */
const samePicture = (a: readonly CellSample[], b: readonly CellSample[], h: number) =>
  a.length === b.length && a.every((s, i) => s.top !== h || b[i]!.top !== h || s.rgb.every((v, k) => v === b[i]!.rgb[k]))

/** Тексты элемента, где может быть «Pcs»: имя, Value и MSAA. */
const statusTexts = (t: UiTexts) => [t.name, t.value, t.legacyName, t.legacyValue, t.legacyDescription]

/** «Pcs: 10» в текстах строки состояния. */
function pcsIn(texts: ReadonlyArray<string | null>): StatusSelection | null {
  for (const text of texts) {
    const m = text ? STATUS_PCS.exec(text) : null
    if (m) return { pcs: Number(m[1]), text: text! }
  }
  return null
}

/** Выделенное в Betsy: строка состояния и доска. */
export class BoardReader {
  private readonly screen: BetsyScreen
  /** Стрелка Print: к ней уводится курсор перед снимком доски при печати. */
  private readonly menu: PrintMenu
  /** Текст строки состояния, где нашлось «Pcs»: дальше читается он один. */
  private statusEl: number | null = null

  constructor(screen: BetsyScreen, menu: PrintMenu) {
    this.screen = screen
    this.menu = menu
  }

  /** Забывает найденный текст строки состояния (окно Betsy сменилось, драйвер забыл элементы). */
  forgetStatus(): void {
    this.statusEl = null
  }

  /** Выделение по строке состояния или `null` — строки «Pcs» не видно. */
  async selection(): Promise<StatusSelection | null> {
    const { driver, log } = this.screen
    if (this.statusEl !== null) {
      const t = await driver.texts(this.statusEl).catch(() => null)
      const found = t && pcsIn(statusTexts(t))
      if (found) return found
      this.statusEl = null
    }
    const { el } = this.screen.window
    const bottom = (await this.screen.mainRect())[3]
    // строки состояния может не быть (тексты прямо в окне): поиск только вширь, без медленного по всем потомкам
    const bar = await this.screen.first(el, { type: 'StatusBar', prune: MAIN.containers })
    const texts = await driver.find(bar ? bar.id : el, { type: 'Text', ...(bar ? {} : { prune: MAIN.containers }) })
    for (const text of texts) {
      if (text.rect[1] < bottom - MAIN.statusBand) continue
      // имя уже прочитано поиском: «Pcs» в нём — без лишних запросов, иначе — значение и MSAA
      const t = pcsIn([text.name]) ? null : await driver.texts(text.id)
      const found = t ? pcsIn(statusTexts(t)) : pcsIn([text.name])
      if (!found) continue
      this.statusEl = text.id
      log.detail(`строка состояния: ${found.text}`)
      return found
    }
    return null
  }

  /** Выделенные ячейки при печати: Betsy вперёд, курсор — к стрелке Print; видно меньше `pcs` — доска листается. */
  boardForPrint(pcs: number): Promise<BoardSelection> {
    return this.read({ pcs })
  }

  /** Видимые выделенные ячейки (слежение): Betsy вперёд не выводится, мышь не трогается, доска не листается. */
  visibleBoard(): Promise<BoardSelection> {
    return this.read(null)
  }

  /** Выделенные ячейки доски: снимок видимого; при печати (`print`) — с листанием до `print.pcs` выделенных. */
  private async read(print: { pcs: number } | null): Promise<BoardSelection> {
    const { driver, log } = this.screen
    const grid = await this.screen.inMain({ type: 'Table', aid: MAIN.board })
    if (!grid) throw fail(message('betsyPrint.noBoard'))
    const started = Date.now()
    const cells = await this.cells(grid)
    if (print) await this.clearView(grid)
    const seen = new Map<string, BoardCell>()
    this.sample(cells, await driver.colors(grid.rect, cells.map((c) => c.rect), BOARD_CELL.step), seen, true)
    const visible = selectedOf(seen).length
    log.detail(`доска: видно ячеек ${cells.length}, выделено ${visible} (${Date.now() - started} мс)`)
    // при печати выделено больше, чем видно: доска листается, пока не найдутся все
    if (print && visible < print.pcs) await this.scrollBoard(grid, cells, seen, print.pcs)
    const selected = selectedOf(seen).map(([name, c]) => ({ name, state: c.state }))
    const covered = [...seen.values()].filter((c) => c.covered).length
    log.detail(`доска: выделено ${selected.length}, перекрыто ${covered} (${Date.now() - started} мс)`)
    for (const c of selected) log.detail(`выделена: ${c.name.replace(/\s+/g, ' ')} — ${c.state}`)
    return { selected, covered }
  }

  /**
   * Перед снимком при печати: Betsy — вперёд, курсор — сразу к стрелке Print (следующий шаг — её меню), не над доской:
   * подсказка и подсветка ячейки под курсором закрыли бы цвета. Снимок — сразу, как подсказки над доской исчезли:
   * подсказка самой кнопки Print появляется позже.
   */
  private async clearView(grid: UiElement): Promise<void> {
    const { screen } = this
    await screen.driver.foreground(screen.window.h).catch(() => false)
    await screen.driver.move(...(await this.menu.printArrow()))
    await screen.until(async () => !(await screen.popupsOver(grid.rect)), WAIT.popupsGone)
    await screen.pause(PAUSE.board)
  }

  /** Видимые ячейки доски: имя и место внутри доски с полем `BOARD_CELL.inset` (у края доски — видимая часть). */
  private async cells(grid: UiElement): Promise<BoardCellPlace[]> {
    const area = grid.rect
    const { inset, min } = BOARD_CELL
    return (await this.screen.driver.cells(grid.id, 'DataItem'))
      .map((c) => ({ name: c.name, rect: [Math.max(c.rect[0], area[0]) + inset, Math.max(c.rect[1], area[1]) + inset, Math.min(c.rect[2], area[2]) - inset, Math.min(c.rect[3], area[3]) - inset] as const }))
      .filter((c) => c.rect[2] - c.rect[0] >= min[0] && c.rect[3] - c.rect[1] >= min[1])
  }

  /**
   * Цвета ячеек по снимку доски — в `seen` по имени ячейки. Ячейка видна на двух страницах — остаётся то, что яснее
   * (`cellRank`): у края доски видна лишь её часть.
   * @param unknown Ячейки с неузнанным цветом — в «Подробно» (почему не найдено выделенное).
   */
  private sample(cells: readonly BoardCellPlace[], samples: readonly CellSample[], seen: Map<string, BoardCell>, unknown = false): void {
    const odd: string[] = []
    samples.forEach((sample, i) => {
      const name = cells[i]!.name
      const cell: BoardCell = sample.top === this.screen.window.h ? { ...classifyCell(sample.rgb), covered: false } : { state: 'unknown', selected: false, covered: true }
      if (!cell.covered && cell.state === 'unknown') odd.push(`${name.replace(/\s+/g, ' ')} rgb(${sample.rgb.join(', ')})`)
      const before = seen.get(name)
      if (!before || cellRank(cell) > cellRank(before)) seen.set(name, cell)
    })
    if (unknown && odd.length) this.screen.log.detail(`доска: цвет не узнан у ${odd.length}: ${odd.slice(0, BOARD_ODD_SHOWN).join('; ')}`)
  }

  /** Снимок мест доски; перед ним — запрос к доске: Betsy отвечает, только освободившись (дорисовав). */
  private async snapshot(grid: UiElement, places: readonly BoardCellPlace[]): Promise<CellSample[]> {
    const { driver } = this.screen
    await driver.texts(grid.id).catch(() => null)
    return driver.colors(grid.rect, places.map((c) => c.rect), BOARD_CELL.step)
  }

  /**
   * Снимок доски после прокрутки, когда Betsy её дорисовал. Betsy подвисает и рисует позже, чем отвечает: сначала
   * картинка на прежних местах (`old`) должна смениться против снимка до щелчка (`before`; не сменилась за
   * `WAIT.boardPaint` — страницы одинаковые), затем снимки повторяются, пока два подряд не совпадут.
   */
  private async settledColors(grid: UiElement, cells: readonly BoardCellPlace[], old: readonly BoardCellPlace[], before: readonly CellSample[]): Promise<CellSample[]> {
    const { screen } = this
    const { h } = screen.window
    const repainted = await screen.until(async () => !samePicture(await this.snapshot(grid, old), before, h), WAIT.boardPaint)
    if (!repainted) screen.log.detail('доска: картинка не сменилась после прокрутки')
    const end = Date.now() + WAIT.boardPaint
    let last = await this.snapshot(grid, cells)
    for (;;) {
      await screen.pause(PAUSE.boardPaint)
      const now = await this.snapshot(grid, cells)
      if (samePicture(now, last, h) || Date.now() >= end) return now
      last = now
    }
  }

  /**
   * Выделено больше, чем видно на доске: доска листается полосой прокрутки — вниз, затем вверх, — пока не найдутся
   * все выделенные или она не кончится, затем возвращается, где была. Листается кнопками полосы, как отчёты:
   * клавиши сбили бы выделение.
   * @throws {MessageError} Betsy не перелистнул доску за `WAIT.scroll`.
   */
  private async scrollBoard(grid: UiElement, first: readonly BoardCellPlace[], seen: Map<string, BoardCell>, pcs: number): Promise<void> {
    const { screen } = this
    const pageOf = (cells: readonly BoardCellPlace[]) => cells.map((c) => c.name).sort().join('\n')
    const read = async () => {
      const cells = await this.cells(grid)
      return { key: pageOf(cells), value: cells }
    }
    let page = pageOf(first)
    let shown = first
    // сколько страниц вниз от начального места
    let shift = 0
    for (const [button, step] of [[BUTTONS.pageDown, 1], [BUTTONS.pageUp, -1]] as const) {
      for (let k = 0; selectedOf(seen).length < pcs && k < PAGES.board; k++) {
        const before = await this.snapshot(grid, shown)
        const now = await screen.scroll(grid, button, MAIN.name, page, read)
        if (!now) break
        this.sample(now.value, await this.settledColors(grid, now.value, shown, before), seen)
        page = now.key
        shown = now.value
        shift += step
        screen.log.detail(`доска, ${button}: видно ячеек ${now.value.length}, выделенных найдено ${selectedOf(seen).length} из ${pcs}`)
      }
    }
    // доска — где была; не вышло — не беда, проверки уже сделаны
    const back = shift > 0 ? BUTTONS.pageUp : BUTTONS.pageDown
    try {
      for (let k = 0; k < Math.abs(shift); k++) {
        const now = await screen.scroll(grid, back, MAIN.name, page, read)
        if (!now) break
        page = now.key
      }
    } catch (e) {
      if (!(e instanceof MessageError)) throw e
      screen.log.detail(`! доска не вернулась на место: ${e.message}`)
    }
  }
}
