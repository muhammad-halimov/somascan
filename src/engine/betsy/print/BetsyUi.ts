/**
 * Betsy (BETSY.NET) на экране Windows (`BetsyDesk` для печати фиши и слежения): окна, меню и отчёты через UI
 * Automation (`WinDriver`), действия — мышью и клавиатурой, как оператор. Betsy только читается и печатает в файл:
 * данные Betsy не меняются. Здесь — связь с окнами и мышь оператора; работа — по частям:
 *
 *   BetsyScreen   общее: главное окно, паузы и отмена, ожидание окон и элементов, щелчки, диалоги, прокрутка таблиц;
 *   BoardReader   выделение: строка состояния «Pcs: N» и цвета выделенных ячеек доски (при печати доска листается);
 *   PrintMenu     меню Print и шаблон: поле «Label-Layout» → список шаблонов (листая) → нужный;
 *   ReportReader  отчёты: Print → «Reinforcement order» / «Production order» — строки таблицы окна (листая);
 *   DocxExport    печать: Print label → Preview → File → Export Document ▸ DOCX File → DOCX Export Options → Save As
 *                 (полный путь) → «Да» на замену → «Нет» на «открыть файл?» → Preview закрывается.
 *
 * Имена окон, меню и кнопок Betsy, сроки ожидания, паузы и смещения курсора — в `BetsySpec` (как в run.py).
 * Паузы — доля пауз оператора (`SPEED`): Betsy не успевает за мгновенными кликами. Отмена печати проверяется
 * в паузах; уборка окон (Preview, окна экспорта, меню) и всё после «Save» доводятся до конца.
 *
 * РИСК: всё держится на именах окон, меню и кнопок Betsy («Print», «Label-Layout», «Print label», «Export Document»,
 * «DOCX File», «Preview…») и английском интерфейсе Betsy; другая версия или язык Betsy — шаг не находит элемент
 * (ошибка с шагом, окна Betsy — в «Подробно»). Пока идёт печать, мышью и клавиатурой управляет программа.
 */
import { MessageError } from '@/shared/messages'
import type { BetsyDesk, BetsyReportKind, DeskLog, StatusSelection } from './BetsyDesk'
import { BetsyScreen } from './BetsyScreen'
import { BoardReader } from './BoardReader'
import { DocxExport } from './DocxExport'
import { PrintMenu } from './PrintMenu'
import { ReportReader } from './ReportReader'
import type { BoardSelection, ReportRow } from './SelectionChecks'
import { WinDriver, WinDriverError } from './windows/WinDriver'

/** Betsy на экране Windows. */
export class BetsyUi implements BetsyDesk {
  private readonly screen: BetsyScreen
  private readonly selected: BoardReader
  private readonly menu: PrintMenu
  private readonly reports: ReportReader
  private readonly docx: DocxExport

  /** @param signal Отмена печати: действия Betsy прекращаются на ближайшей паузе. */
  constructor(driver: WinDriver, log: DeskLog, signal?: AbortSignal) {
    this.screen = new BetsyScreen(driver, log, signal)
    this.menu = new PrintMenu(this.screen)
    this.selected = new BoardReader(this.screen, this.menu)
    this.reports = new ReportReader(this.screen, this.menu)
    this.docx = new DocxExport(this.screen, this.menu)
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
    this.screen.driver.close()
  }

  /** Забывает найденные элементы (долгое слежение: память драйвера); окна остаются. */
  async forget(): Promise<void> {
    this.forgetFound()
    await this.screen.driver.reset()
  }

  /** Найденное в главном окне больше не годится: обзор окна, строка состояния, доска, кнопка Print. */
  private forgetFound(): void {
    this.screen.forgetSurvey()
    this.selected.forget()
    this.menu.forget()
  }

  async attach(): Promise<{ title: string; pid: number }> {
    const { title, pid, changed } = await this.screen.attach()
    if (changed) this.forgetFound()
    // окно то же, но его могли развернуть или сдвинуть: место кнопки Print читается заново
    this.menu.moved()
    return { title, pid }
  }

  async prepare(confirmed: () => boolean): Promise<void> {
    const { screen } = this
    // по порядку печати; `false` — дальше заранее не читать
    const steps: Array<() => Promise<unknown>> = [
      () => this.attach(),
      // свёрнутое окно: места элементов ничего не значат — всё найдёт печать, когда выведет Betsy вперёд
      async () => !(await screen.minimized()),
      () => screen.survey(),
      () => this.selected.selection(),
      () => this.menu.locate(),
      () => this.selected.prepare(),
    ]
    try {
      for (const step of steps) {
        // запись подтверждена — остальное сделает печать (сначала мышь и курсор)
        if (confirmed() || (await step()) === false) return
      }
    } catch (e) {
      // Betsy не запущен или не ответил: печать найдёт всё сама и скажет, чего нет; драйвер умер — печати не будет
      if (e instanceof WinDriverError ? !screen.driver.alive : !(e instanceof MessageError)) throw e
      screen.log.detail(`! заранее не вышло: ${(e as Error).message}`)
    }
  }

  preflight(): Promise<void> {
    return this.docx.preflight()
  }

  focus(): Promise<boolean> {
    return this.screen.focus()
  }

  selection(): Promise<StatusSelection | null> {
    return this.selected.selection()
  }

  boardForPrint(pcs: number): Promise<BoardSelection> {
    return this.selected.boardForPrint(pcs)
  }

  visibleBoard(pcs: number): Promise<BoardSelection> {
    return this.selected.visibleBoard(pcs)
  }

  report(kind: BetsyReportKind): Promise<ReportRow[]> {
    return this.reports.read(kind)
  }

  setTemplate(template: string): Promise<void> {
    return this.menu.setTemplate(template)
  }

  printDocx(template: string, file: string): Promise<boolean> {
    return this.docx.printDocx(template, file)
  }

  closePopups(): Promise<void> {
    return this.screen.closePopups()
  }

  async hold(onEscape: () => void): Promise<void> {
    const { driver, log } = this.screen
    driver.onEvent = (event) => {
      if (event === 'escape') onEscape()
    }
    try {
      await driver.hold(true)
      log.detail('мышь оператора заблокирована до конца записи, Esc — отмена')
    } catch (e) {
      // не вышло (Windows не дал поставить хук) — запись идёт и без блокировки
      if (!(e instanceof WinDriverError) || !driver.alive) throw e
      log.detail(`! мышь не заблокирована: ${e.message}`)
    }
  }

  async release(): Promise<void> {
    const { driver } = this.screen
    driver.onEvent = null
    await driver.hold(false)
  }

  async centerCursor(): Promise<void> {
    const { driver } = this.screen
    const [w, h] = await driver.screen()
    await driver.move(Math.round(w / 2), Math.round(h / 2))
  }
}
