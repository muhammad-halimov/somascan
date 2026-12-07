/**
 * Betsy для печати фиши — то, что нужно `BetsyPrinter` и слежению: найти окно, прочитать выделенное, отчёты,
 * выбрать шаблон, напечатать в DOCX. Настоящий — `BetsyUi` (окна Windows через `WinDriver`), в проверках — подделка.
 * Связь с окнами не сработала — `DeskLostError`: печать прерывается с именем шага.
 */
import { message, type Message } from '@/shared/messages'
import type { BoardSelection, ReportRow } from './SelectionChecks'

/** Шаги печати (подписи — `betsyPrint.step.*`). */
export type PrintStep =
  | 'driver'
  | 'prepare'
  | 'standby'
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

/** Подпись шага печати (`betsyPrint.step.*`). */
export const stepName = (step: PrintStep): Message => message(`betsyPrint.step.${step}`)

/**
 * Связь с окнами Windows не сработала: драйвер окон не ответил, упал или ответил ошибкой (`WinDriverError` — такая
 * ошибка). Печать прерывается с именем шага (`betsyPrint.driverLost`).
 */
export class DeskLostError extends Error {
  constructor(text: string) {
    super(text)
    this.name = 'DeskLostError'
  }
}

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
  /**
   * Заранее, пока оператор подтверждает запись (запасной запуск движка): окно Betsy, строка состояния, доска с её
   * ячейками и кнопка Print находятся и запоминаются — печати останется снять цвета и щёлкнуть. Только чтение:
   * ни мыши, ни клавиш, Betsy вперёд не выводится. Не вышло (Betsy не запущен, свёрнут) — печать найдёт всё сама.
   * @param confirmed Запись уже подтверждена: новые шаги не начинаются (начатый доводится до конца).
   */
  prepare(confirmed: () => boolean): Promise<void>
  /** Выделение по строке состояния или `null` — строки «Pcs» не видно. */
  selection(): Promise<StatusSelection | null>
  /**
   * Выделенные ячейки доски по цвету — при печати. Курсор не трогается, пока без этого можно: все выделенные видны
   * и зелёные — следующий его ход — щелчок по Print; подсказка или подсветка ячейки под ним мешает — он уходит туда,
   * где понадобится следующим (к полосе прокрутки или к Print), и доска снимается заново.
   * @param pcs Сколько выделено по строке состояния: видно меньше — доска листается, пока не найдутся все,
   *   и возвращается, где была.
   */
  boardForPrint(pcs: number): Promise<BoardSelection>
  /**
   * Выделенные ячейки доски по цвету — слежение: только видимые; Betsy вперёд не выводится, мышь не трогается.
   * @param pcs Сколько выделено по строке состояния: найдены все — ячейки, закрытые другим окном, не в счёт.
   */
  visibleBoard(pcs: number): Promise<BoardSelection>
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
