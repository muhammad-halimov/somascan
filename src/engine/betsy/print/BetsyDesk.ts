/**
 * Betsy для печати фиши — то, что нужно `BetsyPrinter` и слежению: найти окно, прочитать выделенное, отчёты,
 * выбрать шаблон, напечатать в DOCX. Настоящий — `BetsyUi` (окна Windows через `WinDriver`), в проверках — подделка.
 */
import type { BoardSelection, ReportRow } from './SelectionChecks'

/** Шаги печати (подписи — `betsyPrint.step.*`). */
export type PrintStep =
  | 'driver'
  | 'attach'
  | 'selection'
  | 'board'
  | 'reinforcement'
  | 'production'
  | 'template'
  | 'printLabel'
  | 'previewFile'
  | 'exportDocx'
  | 'exportOptions'
  | 'saveAs'
  | 'confirmSave'
  | 'openQuestion'
  | 'checkFile'
  | 'closePreview'

/** Отчёты Betsy, из которых читаются выделенные элементы. */
export type BetsyReportKind = 'reinforcement' | 'production'

/** Куда Betsy пишет ход работы. */
export interface DeskLog {
  /** Шаг — в журнал прогона. */
  step(step: PrintStep): void
  /** Подробность как есть (окна, тексты элементов, клики) — в «Подробно». */
  detail(text: string): void
}

/** Выделение по строке состояния Betsy: «Pcs: 10 …». */
export interface StatusSelection {
  pcs: number
  /** Строка состояния целиком (меняется с выделением). */
  text: string
}

/** Betsy для печати фиши. */
export interface BetsyDesk {
  /**
   * Находит окно Betsy.
   * @throws {MessageError} Окна BETSY.NET нет.
   */
  attach(): Promise<{ title: string; pid: number }>
  /**
   * Перед печатью: не открыт ли Preview или окно экспорта.
   * @throws {MessageError} Открыто — печать не начинается.
   */
  preflight(): Promise<void>
  /**
   * Betsy — на передний план поверх всех окон (свёрнутый — разворачивается): клики и клавиши идут по экрану, меню
   * и доску не должно закрывать другое окно.
   * @returns Вышел ли Betsy вперёд.
   */
  focus(): Promise<boolean>
  /** Выделение по строке состояния или `null` — строки «Pcs» не видно. */
  selection(): Promise<StatusSelection | null>
  /**
   * Выделенные ячейки доски по цвету.
   * @param active Вывести Betsy вперёд и увести курсор с доски к стрелке Print (следующий шаг): подсказка ячейки
   *   закрыла бы цвета; слежение — без этого.
   */
  board(active: boolean): Promise<BoardSelection>
  /** Строки отчёта Betsy о выделенных элементах. */
  report(kind: BetsyReportKind): Promise<ReportRow[]>
  /** Выбирает шаблон «Label-Layout» в меню Print. */
  setTemplate(template: string): Promise<void>
  /**
   * Print label → Preview → DOCX в `file` → Preview закрывается.
   * @returns Создан ли файл.
   */
  printDocx(template: string, file: string): Promise<boolean>
  /**
   * Держит мышь оператора, пока идёт запись: его движения и клики не доходят до окон (клики программы — доходят),
   * Esc на его клавиатуре — `onEscape` (отмена). Отпускается `release` и при закрытии связи.
   */
  hold(onEscape: () => void): Promise<void>
  /** Отпускает мышь оператора. */
  release(): Promise<void>
  /** Закрывает всплывающие меню (Esc). */
  closePopups(): Promise<void>
  /** Курсор — в середину экрана (после печати). */
  centerCursor(): Promise<void>
  /** Закрывает связь с окнами Windows. */
  close(): void
}
