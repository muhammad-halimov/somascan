/**
 * Выделенное в Betsy: строка состояния «Pcs: N» и цвета выделенных ячеек доски (`ppcGridControl`, `BoardColors`).
 *
 *   строка состояния  ищется внизу главного окна (`MAIN.statusBand`) — в обзоре окна (`BetsyScreen.survey`), иначе
 *                     поиском; текст, где нашлось «Pcs», дальше читается он один (до смены окна Betsy или `forget`);
 *   доска             снимок цветов ячеек. Слежение смотрит только видимое и мышь не трогает. При печати:
 *                     первый взгляд — курсор не трогается (он в середине экрана): все выделенные видны и зелёные —
 *                     готово, следующий ход курсора — щелчок по Print. Нет — снимок повторяется чуть позже (Betsy
 *                     только что вывели вперёд — мог не дорисовать). Всё ещё нет, а курсор над доской (подсказка
 *                     или подсветка ячейки под ним закрывают цвета) — второй взгляд: курсор уходит туда, где
 *                     понадобится следующим (к кнопке полосы прокрутки, если доску придётся листать, иначе к стрелке
 *                     Print), и доска снимается заново. Выделено больше, чем видно, — доска листается кнопками полосы
 *                     прокрутки («Page Down» / «Page Up») и возвращается, где была;
 *   заранее           пока оператор подтверждает запись (`prepare`), доска и её ячейки уже найдены: перед печатью
 *                     сверяется ключ страницы (место доски, первая ячейка и полосы прокрутки) — тот же — список
 *                     ячеек годится, снимается только цвет.
 *
 * Betsy при прокрутке подвисает и дорисовывает доску позже, чем отвечает: после щелчка ждём, пока сменится картинка,
 * затем — пока два снимка подряд не совпадут. Картинку до щелчка («спокойную») снимаем, когда курсор уже стоит
 * на кнопке полосы прокрутки и над доской нет ни подсказок, ни их теней: после неё до щелчка курсор не двигается,
 * и сменить картинку может только сама прокрутка — иначе уход подсказки сошёл бы за перерисовку, и старая картинка
 * досталась бы новой странице. Ячейки, которых касается другое окно Betsy (подсказка, тень), в снимке — «закрытые».
 *
 * Ячейки, закрытые другим окном, важны, только пока найдены не все выделенные (`Pcs`): найдены все — закрытые
 * не выделены, и проверке «доска не закрыта» мешать не должны (окно программы поверх части доски — обычное дело).
 */
import { message, MessageError } from '@/shared/messages'
import type { StatusSelection } from './BetsyDesk'
import { fail, overlaps, type BetsyScreen, type Page } from './BetsyScreen'
import { BOARD_CELL, BUTTONS, MAIN, PAGES, PAUSE, STATUS_PCS, WAIT } from './BetsySpec'
import { classifyCell, type CellState } from './BoardColors'
import type { PrintMenu } from './PrintMenu'
import type { BoardSelection } from './SelectionChecks'
import { WinDriverError, type CellSample, type Rect, type UiElement, type UiTexts } from './windows/WinDriver'

/** Сколько ячеек с неузнанным цветом показывать в «Подробно». */
const BOARD_ODD_SHOWN = 8

/** «Окно» в середине ячейки, которой касается другое окно Betsy (`shot`): не окно Betsy — ячейка считается закрытой. */
const TOUCHED = 0

/** Доска в главном окне Betsy. */
const BOARD = { type: 'Table', aid: MAIN.board } as const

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

/** Доска, найденная заранее (`prepare`): её видимые ячейки и ключ страницы на тот момент. */
interface PreparedBoard {
  grid: UiElement
  cells: BoardCellPlace[]
  key: string
}

/** Насколько ясно видна ячейка: перекрыта < не выделена < выделена, цвет не узнан < выделена и узнана. */
const cellRank = (c: BoardCell) => (c.covered ? 0 : !c.selected ? 1 : c.state === 'unknown' ? 2 : 3)

/** Выделенные ячейки: имя и снимок. */
const selectedOf = (seen: ReadonlyMap<string, BoardCell>) => [...seen.entries()].filter(([, c]) => c.selected)

/** Все выделенные найдены и зелёные: доску больше незачем ни смотреть, ни листать. */
const allGreen = (seen: ReadonlyMap<string, BoardCell>, pcs: number) => {
  const selected = selectedOf(seen)
  return pcs >= 1 && selected.length === pcs && selected.every(([, c]) => c.state === 'green')
}

/** Ячейки, закрытые другим окном: их цвет не виден. */
const hiddenOf = (seen: ReadonlyMap<string, BoardCell>) => [...seen.values()].filter((c) => c.covered).length

/** Имена видимых ячеек одной строкой: страница доски целиком. */
const namesOf = (cells: readonly BoardCellPlace[]) => cells.map((c) => c.name).sort().join('\n')

const inside = (r: Rect, [x, y]: readonly [number, number]) => x >= r[0] && x < r[2] && y >= r[1] && y < r[3]

/**
 * Одна ли картинка на двух снимках одних и тех же мест (`h` — окно Betsy): места, закрытые другим окном (подсказкой,
 * тенью) хоть на одном, не в счёт — уход подсказки картинку доски не меняет. Сверяется и основной цвет, и сумма
 * точек ячейки (`sum`): у соседних страниц цвета бывают те же, а тексты в ячейках — другие.
 */
const samePicture = (a: readonly CellSample[], b: readonly CellSample[], h: number) =>
  a.length === b.length && a.every((s, i) => s.top !== h || b[i]!.top !== h || (s.rgb.every((v, k) => v === b[i]!.rgb[k]) && s.sum === b[i]!.sum))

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
  /** Стрелка Print: туда уходит курсор с доски, если её не придётся листать. */
  private readonly menu: PrintMenu
  /** Текст строки состояния, где нашлось «Pcs»: дальше читается он один. */
  private statusEl: number | null = null
  /** Доска: находится один раз на окно Betsy, её место перечитывается. */
  private grid: UiElement | null = null
  /** Доска и ячейки, найденные заранее (`prepare`), — на одну печать. */
  private prepared: PreparedBoard | null = null

  constructor(screen: BetsyScreen, menu: PrintMenu) {
    this.screen = screen
    this.menu = menu
  }

  /** Забывает найденное (окно Betsy сменилось, драйвер забыл элементы): строку состояния, доску, подготовленное. */
  forget(): void {
    this.statusEl = null
    this.grid = null
    this.prepared = null
  }

  /** Ошибка драйвера, после которой он ещё работает (элемента уже нет, окно не ответило): «не вышло», а не обрыв связи. */
  private soft(e: unknown): null {
    if (!(e instanceof WinDriverError) || !this.screen.driver.alive) throw e
    return null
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
    const started = Date.now()
    const bottom = (await this.screen.mainRect())[3]
    const inBand = (texts: readonly UiElement[]) => texts.filter((text) => text.rect[1] >= bottom - MAIN.statusBand)
    /** @param fresh Тексты только что найдены: имя из поиска — живое; из обзора — могло устареть, читается заново. */
    const among = async (texts: readonly UiElement[], fresh: boolean): Promise<StatusSelection | null> => {
      for (const text of texts) {
        // «Pcs» в только что прочитанном имени — без лишних запросов, иначе — имя, значение и MSAA сейчас
        const t = fresh && pcsIn([text.name]) ? null : await driver.texts(text.id).catch((e: unknown) => this.soft(e))
        const found = t ? pcsIn(statusTexts(t)) : fresh ? pcsIn([text.name]) : null
        if (!found) continue
        this.statusEl = text.id
        log.detail(`строка состояния (${Date.now() - started} мс): ${found.text}`)
        return found
      }
      return null
    }
    const surveyed = async () => inBand((await this.screen.survey()).filter((e) => e.type === 'Text'))
    // сначала — среди текстов обзора окна (он уже сделан или нужен и доске, и кнопке Print)
    const old = this.screen.surveyed
    let known = await surveyed()
    const quick = await among(known, false)
    if (quick) return quick
    if (old) {
      // обзор сделан раньше и мог устареть (окно развернули или сдвинули, элементы пересозданы): один раз заново
      this.screen.forgetSurvey()
      known = await surveyed()
      const again = await among(known, false)
      if (again) return again
    }
    // свежий обзор видел тексты внизу окна, но «Pcs» в них нет — выделения в строке состояния нет: поиск не добавит
    if (known.length) return null
    const { el } = this.screen.window
    // обзор текстов не видел вовсе (другое строение окна): поиск только вширь, без медленного по всем потомкам
    const bar = await this.screen.first(el, { type: 'StatusBar', prune: MAIN.containers })
    return among(inBand(await driver.find(bar ? bar.id : el, { type: 'Text', ...(bar ? {} : { prune: MAIN.containers }) })), true)
  }

  /**
   * Заранее, пока оператор подтверждает запись: доска и её видимые ячейки (только чтение — ни мыши, ни окон).
   * Печать возьмёт их, если страница доски к тому времени та же (`page`).
   */
  async prepare(): Promise<void> {
    const started = Date.now()
    const grid = await this.board()
    // ключ страницы — до и после списка ячеек: доску листали, пока он читался, — список не годится
    const key = await this.pageKey(grid)
    const cells = await this.cells(grid)
    const still = key !== null && (await this.pageKey(grid)) === key
    this.prepared = still ? { grid, cells, key } : null
    this.screen.log.detail(`доска заранее: ячеек ${cells.length}${still ? '' : ' — ключа страницы нет, печать прочтёт их заново'} (${Date.now() - started} мс)`)
  }

  /** Выделенные ячейки при печати: видно меньше `pcs` — доска листается; курсор трогается, только когда без этого никак. */
  boardForPrint(pcs: number): Promise<BoardSelection> {
    return this.read(pcs, true)
  }

  /** Видимые выделенные ячейки (слежение): Betsy вперёд не выводится, мышь не трогается, доска не листается. */
  visibleBoard(pcs: number): Promise<BoardSelection> {
    return this.read(pcs, false)
  }

  /**
   * Доска с её местом сейчас.
   * @throws {MessageError} Доски нет.
   */
  private async board(): Promise<UiElement> {
    this.grid = await this.screen.placed(this.grid, BOARD)
    if (!this.grid) throw fail(message('betsyPrint.noBoard'))
    return this.grid
  }

  /**
   * Ключ страницы доски: место доски, первая ячейка (имя — с номером строки и датой колонки — и место) и кнопки
   * полос прокрутки (их места — положение ползунков). Меняется при любой прокрутке доски и при сдвиге окна;
   * читается за 3 запроса, не обходя ячейки. `null` — ключа нет: первой ячейки или полос прокрутки не видно
   * (по одной первой ячейке прокрутку вбок при закреплённой колонке не заметить) либо прочитать не вышло.
   */
  private async pageKey(grid: UiElement): Promise<string | null> {
    const { driver } = this.screen
    try {
      const rect = await driver.rect(grid.id)
      const [first] = await driver.find(grid.id, { type: 'DataItem', first: true })
      const bars = await driver.find(grid.id, { type: 'Button', prune: MAIN.containers, windowed: true })
      if (!first || !bars.length) return null
      return JSON.stringify([rect, first.name, first.rect, bars.map((b) => [b.name, b.rect])])
    } catch (e) {
      return this.soft(e)
    }
  }

  /**
   * Доска и её видимые ячейки: найденные заранее (`prepare`), если страница доски та же, что была тогда (доску
   * не листали, окно не двигали), иначе — заново.
   * @returns `ready` — ячейки взяты из найденного заранее.
   */
  private async page(): Promise<{ grid: UiElement; cells: BoardCellPlace[]; ready: boolean }> {
    const prepared = this.prepared
    this.prepared = null
    if (prepared && (await this.pageKey(prepared.grid)) === prepared.key) return { grid: prepared.grid, cells: prepared.cells, ready: true }
    const grid = await this.board()
    return { grid, cells: await this.cells(grid), ready: false }
  }

  /**
   * Выделенные ячейки доски по снимку цветов; при печати (`print`) — со вторым взглядом и листанием до `pcs`
   * выделенных (см. описание модуля).
   */
  private async read(pcs: number, print: boolean): Promise<BoardSelection> {
    const { driver, log } = this.screen
    const started = Date.now()
    const page = await this.page()
    const { grid } = page
    let { cells } = page
    const listed = Date.now()
    if (print) await driver.foreground(this.screen.window.h).catch(() => false)
    const seen = new Map<string, BoardCell>()
    const look = async () => {
      seen.clear()
      this.sample(cells, await this.shot(grid, cells), seen, true)
    }
    // первый взгляд: курсор не трогается
    await look()
    log.detail(`доска: видно ячеек ${cells.length}, выделено ${selectedOf(seen).length} (${page.ready ? 'ячейки — заранее' : `ячейки ${listed - started} мс`}, цвета ${Date.now() - listed} мс)`)
    if (print && !allGreen(seen, pcs)) {
      // Betsy только что вывели вперёд: доска могла не успеть перерисоваться — тот же снимок чуть позже
      await this.screen.pause(PAUSE.boardPaint)
      await look()
    }
    if (print && !allGreen(seen, pcs)) {
      if (page.ready) {
        // список ячеек — найденный заранее: прежде чем верить «не все зелёные», — свежий
        cells = await this.cells(grid)
        await look()
      }
      const at = allGreen(seen, pcs) ? null : await this.cursor(grid)
      if (at) {
        // второй взгляд: под курсором — подсказка или подсветка ячейки; курсор уходит туда, где понадобится следующим.
        // Выделенными могут оказаться закрытые ячейки и та, что под курсором, если её цвет не узнан: с ними
        // выделенных всё равно меньше `pcs` — доску придётся листать
        const under = cells.find((c) => inside(c.rect, at))
        const hovered = under ? seen.get(under.name) : undefined
        const unclear = hiddenOf(seen) + (hovered && !hovered.covered && !hovered.selected && hovered.state === 'unknown' ? 1 : 0)
        const paging = selectedOf(seen).length + unclear < pcs
        await this.leaveBoard(grid, paging)
        await look()
        log.detail(`доска, второй взгляд (курсор — ${paging ? 'у полосы прокрутки' : 'у Print'}): выделено ${selectedOf(seen).length}`)
      }
      // выделено больше, чем видно: доска листается, пока не найдутся все
      if (selectedOf(seen).length < pcs) await this.scrollBoard(grid, cells, seen, pcs)
    }
    const selected = selectedOf(seen).map(([name, c]) => ({ name, state: c.state }))
    const hidden = hiddenOf(seen)
    log.detail(`доска: выделено ${selected.length}, перекрыто ${hidden} (${Date.now() - started} мс)`)
    for (const c of selected) log.detail(`выделена: ${c.name.replace(/\s+/g, ' ')} — ${c.state}`)
    // найдены все выделенные — закрытые ячейки не выделены: не в счёт
    return { selected, covered: selected.length >= pcs ? 0 : hidden }
  }

  /**
   * Где курсор, если он над доской; `null` — не над ней. Не узнать — считаем, что над доской, в её середине
   * (второй взгляд не повредит).
   */
  private async cursor(grid: UiElement): Promise<readonly [number, number] | null> {
    const at = await this.screen.driver.cursor().catch((e: unknown) => this.soft(e))
    if (!at) return [Math.round((grid.rect[0] + grid.rect[2]) / 2), Math.round((grid.rect[1] + grid.rect[3]) / 2)]
    return inside(grid.rect, at) ? at : null
  }

  /**
   * Курсор — с доски туда, где понадобится следующим: доску придётся листать (`paging`) — к кнопке полосы прокрутки,
   * иначе (или кнопки нет) — к стрелке Print; затем ждём, пока подсказки над доской исчезнут.
   */
  private async leaveBoard(grid: UiElement, paging: boolean): Promise<void> {
    const { screen } = this
    const button = paging ? ((await screen.scrollPoint(grid, BUTTONS.pageDown)) ?? (await screen.scrollPoint(grid, BUTTONS.pageUp))) : null
    await screen.driver.move(...(button ?? (await this.menu.printArrow())))
    await this.clear(grid)
  }

  /** Ждёт, пока над доской не останется других окон Betsy (подсказок, их теней), и даёт ячейке под ушедшим курсором перерисоваться. */
  private async clear(grid: UiElement): Promise<void> {
    const { screen } = this
    await screen.until(async () => !(await screen.overlays(grid.rect)).length, WAIT.popupsGone)
    await screen.pause(PAUSE.board)
  }

  /**
   * Снимок мест доски: основной цвет каждого и чем оно закрыто. Место, которого касается другое окно Betsy
   * (подсказка, её тень — до и после снимка), считается закрытым, даже если середина видна: по краю цвет уже не тот.
   */
  private async shot(grid: UiElement, places: readonly BoardCellPlace[]): Promise<CellSample[]> {
    const { screen } = this
    const before = await screen.overlays(grid.rect)
    const samples = await screen.driver.colors(grid.rect, places.map((c) => c.rect), BOARD_CELL.step)
    const over = [...before, ...(await screen.overlays(grid.rect))]
    if (!over.length) return samples
    return samples.map((sample, i) => (over.some((r) => overlaps(r, places[i]!.rect)) ? { ...sample, top: TOUCHED } : sample))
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

  /**
   * Снимок мест доски; перед ним — запрос к доске, на который отвечает сама Betsy (тексты элемента, а не его место —
   * место Windows знает и без неё): она отвечает, только освободившись (дорисовав).
   */
  private async snapshot(grid: UiElement, places: readonly BoardCellPlace[]): Promise<CellSample[]> {
    await this.screen.driver.texts(grid.id).catch(() => null)
    return this.shot(grid, places)
  }

  /** Спокойный снимок мест доски: снимки повторяются, пока два подряд не совпадут (не дольше `WAIT.boardPaint`). */
  private async settled(grid: UiElement, places: readonly BoardCellPlace[]): Promise<CellSample[]> {
    const { screen } = this
    const end = Date.now() + WAIT.boardPaint
    let last = await this.snapshot(grid, places)
    for (;;) {
      await screen.pause(PAUSE.boardPaint)
      const now = await this.snapshot(grid, places)
      if (samePicture(now, last, screen.window.h) || Date.now() >= end) return now
      last = now
    }
  }

  /**
   * Снимок доски после прокрутки, когда Betsy её дорисовал. Betsy подвисает и рисует позже, чем отвечает: сначала
   * картинка на прежних местах (`old`) должна смениться против спокойного снимка до щелчка (`before`; не сменилась
   * за `WAIT.boardPaint` — страницы одинаковые), затем — спокойный снимок новых мест (`settled`).
   */
  private async settledColors(grid: UiElement, cells: readonly BoardCellPlace[], old: readonly BoardCellPlace[], before: readonly CellSample[]): Promise<CellSample[]> {
    const { screen } = this
    const repainted = await screen.until(async () => !samePicture(await this.snapshot(grid, old), before, screen.window.h), WAIT.boardPaint)
    if (!repainted) screen.log.detail('доска: картинка не сменилась после прокрутки')
    return this.settled(grid, cells)
  }

  /**
   * Выделено больше, чем видно на доске: доска листается полосой прокрутки — вниз, затем вверх, — пока не найдутся
   * все выделенные или она не кончится, затем возвращается, где была. Листается кнопками полосы, как отчёты:
   * клавиши сбили бы выделение. Курсор всё это время — на полосе прокрутки: у доски только те ходы, без которых никак.
   * @throws {MessageError} Betsy не перелистнул доску за `WAIT.scroll`.
   */
  private async scrollBoard(grid: UiElement, first: readonly BoardCellPlace[], seen: Map<string, BoardCell>, pcs: number): Promise<void> {
    const { screen } = this
    // вперёд страница узнаётся по именам ячеек: их список всё равно нужен для снимка цветов
    const read = async (): Promise<Page<BoardCellPlace[]>> => {
      const cells = await this.cells(grid)
      return { key: namesOf(cells), value: cells }
    }
    let page = namesOf(first)
    let shown = first
    // спокойный снимок показанной страницы: с ним сверяется картинка после щелчка (у следующих страниц он уже есть)
    let calm: CellSample[] | null = null
    // ключ страницы до листания: сменился с первой же страницей — различает страницы, по нему доска вернётся на место
    const start = await this.pageKey(grid)
    let keyed: boolean | null = null
    // сколько страниц вниз от начального места
    let shift = 0
    for (const [button, step] of [[BUTTONS.pageDown, 1], [BUTTONS.pageUp, -1]] as const) {
      for (let k = 0; selectedOf(seen).length < pcs && k < PAGES.board; k++) {
        const now = await screen.scroll(grid, button, MAIN.name, page, read, async () => {
          // курсор уже на кнопке и до щелчка не двинется: над доской не должно остаться подсказок
          await this.clear(grid)
          calm ??= await this.settled(grid, shown)
        })
        if (!now) break
        // `calm` снят в `parked` перед щелчком
        const colors = await this.settledColors(grid, now.value, shown, calm!)
        this.sample(now.value, colors, seen)
        keyed ??= start !== null && ![null, start].includes(await this.pageKey(grid))
        page = now.key
        shown = now.value
        calm = colors
        shift += step
        screen.log.detail(`доска, ${button}: видно ячеек ${now.value.length}, выделенных найдено ${selectedOf(seen).length} из ${pcs}`)
      }
    }
    await this.scrollBack(grid, shift, page, keyed === true)
  }

  /**
   * Доска — где была: `shift` страниц назад. Здесь цвета не нужны, и страница узнаётся по её ключу (`pageKey`: 3 запроса
   * вместо обхода всех ячеек) — если на пути вперёд он страницы различал (`keyed`); иначе — по именам ячеек, как
   * при листании вперёд. Не вернулась — не беда, проверки уже сделаны.
   */
  private async scrollBack(grid: UiElement, shift: number, names: string, keyed: boolean): Promise<void> {
    const { screen } = this
    if (!shift) return
    const back = shift > 0 ? BUTTONS.pageUp : BUTTONS.pageDown
    const quick = keyed ? await this.pageKey(grid) : null
    let page = quick ?? names
    // ключ не прочитался сейчас — «страница та же»: опрос продолжается
    const read = async (): Promise<Page<null>> => ({ key: quick === null ? namesOf(await this.cells(grid)) : ((await this.pageKey(grid)) ?? page), value: null })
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
