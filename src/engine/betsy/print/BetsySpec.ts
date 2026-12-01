/**
 * Betsy (BETSY.NET, английский интерфейс) и диалоги Windows глазами `BetsyUi`: заголовки окон, имена меню, полей
 * и кнопок, AutomationId таблиц — всё, по чему программа их находит, — и сколько чего ждать. Другая версия или язык
 * Betsy, медленный компьютер — правится здесь, а не по коду.
 *
 * Сроки и паузы — как в run.py: сроки ожидания — в мс, паузы оператора — в секундах до поправки `SPEED`.
 */
import type { BetsyReportKind } from './BetsyDesk'

/** Окна Betsy и диалоги Windows. */
export const WINDOWS = {
  /** Главное окно: регулярное выражение заголовка. */
  main: 'BETSY\\.NET',
  /** Начало заголовка предпросмотра печати. */
  preview: 'Preview',
  /** Параметры экспорта в DOCX; конец заголовка параметров любого экспорта (не DOCX — отменяется). */
  docxOptions: 'DOCX Export Options',
  exportOptions: 'Export Options',
  /** Вопрос «открыть файл?» после экспорта. */
  exportQuestion: 'Export',
  /** Часть заголовка «Confirm Save As» (файл есть — заменить?). */
  confirm: 'Confirm',
  /** Класс диалогов Windows (Save As, Confirm) и класс теней меню (не всплывающее окно). */
  dialogClass: '#32770',
  shadowClass: 'SysShadow',
} as const

/**
 * Главное окно: доска (AutomationId таблицы), строка состояния внизу (не выше, пикселей) и большие контейнеры —
 * строку состояния, кнопку Print и доску ищем, не заходя внутрь них (в доске — тысячи ячеек).
 */
export const MAIN = {
  board: 'ppcGridControl',
  statusBand: 80,
  containers: ['Table', 'DataGrid', 'List', 'Tree'],
} as const

/** Меню Print: кнопка, пункты, поле шаблона «Label-Layout» и его выпадающий список. */
export const PRINT_MENU = {
  button: 'Print',
  labelLayout: 'Label-Layout',
  labelEdit: 'Editing control',
  printLabel: 'Print label',
  /** Список шаблонов: таблица с этой колонкой; стрелка поля — «Open», у открытого списка — «Close». */
  listHeader: 'Name',
  listOpen: 'Open',
  listClose: 'Close',
} as const

/** Отчёты: пункт меню Print, конец заголовка окна, AutomationId таблицы (нет — первая таблица окна). */
export const REPORTS: Record<BetsyReportKind, { menu: string; title: string; grid: string | null }> = {
  reinforcement: { menu: 'Reinforcement order', title: 'Reinforcement Order', grid: 'gridControl' },
  production: { menu: 'Production order', title: 'Production Order', grid: null },
}

/** Предпросмотр: меню File, пункты экспорта, крестик в панели (не ниже `exitBand` пикселей от верха окна). */
export const PREVIEW = {
  file: 'File',
  exportDocument: 'Export Document',
  docx: 'DOCX File',
  exit: ['Exit', 'Close Preview'],
  exitBand: 120,
} as const

/** Кнопки (имя без «&»): диалоги Windows — по-английски и по-русски. */
export const BUTTONS = {
  ok: ['OK', 'ОК'],
  save: ['Save', 'Сохранить'],
  yes: ['Yes', 'Да'],
  no: ['No', 'Нет'],
  cancel: ['Cancel'],
  close: 'Close',
  pageDown: 'Page Down',
  pageUp: 'Page Up',
} as const

/** Поле имени файла в Save As (AutomationId). */
export const SAVE_AS_NAME = '1001'

/**
 * Куда вести мышь, пиксели (как в run.py): стрелка у правого края кнопки или поля; «Export Document» — к правому
 * краю (подменю открывается наведением, щелчок экспортирует в PDF), стрелка ▸ — у самого края; в подменю — чуть
 * правее левого края; всплывающее окно меньше `popup` — не окно.
 */
export const OFFSETS = {
  arrow: 8,
  submenu: 12,
  submenuArrow: 6,
  submenuItem: 15,
  popup: 5,
} as const

/** Сколько раз листать: отчёт, список шаблонов вниз, затем вверх. */
export const PAGES = {
  report: 40,
  list: [
    [BUTTONS.pageDown, 12],
    [BUTTONS.pageUp, 20],
  ],
} as const

/** Сколько ждать, мс. */
export const WAIT = {
  /** Взгляд: уже открытое меню, кнопка поля. */
  glance: 300,
  /** Сразу: поле шаблона, пока меню открыто. */
  instant: 100,
  /** Меню после щелчка (Print, File, Export Document). */
  menu: 6000,
  /** Пункт «Print label» в открытом меню; меню открыто заново. */
  printLabel: 1000,
  menuAgain: 5000,
  /** Поле шаблона после щелчка по пункту; поле до щелчка. */
  field: 5000,
  fieldBefore: 400,
  /** Список шаблонов открылся; шаблон применился. */
  list: 4000,
  applied: 3000,
  /** Отчёт: пункт меню, окно, строки таблицы. */
  reportItem: 3000,
  reportWindow: 30_000,
  reportRows: 15_000,
  /** Окно закрылось кнопкой; после WM_CLOSE. */
  closed: 3000,
  closedForced: 5000,
  /** Подсказки над доской исчезли (курсор ушёл к кнопке Print). */
  popupsGone: 1500,
  /** Preview после «Print label» (большие фиши печатаются долго); отменили, пока его нет, — ещё столько. */
  preview: 110_000,
  previewLate: 15_000,
  /** Меню File в Preview. */
  previewMenu: 15_000,
  /** Подменю «DOCX File» наведением и стрелкой; щелчком по стрелке. */
  submenu: 2500,
  submenuClick: 3000,
  /** Окно параметров DOCX; после Enter. */
  options: 4000,
  optionsAgain: 6000,
  /** Окно Save As; закрылось после Save. */
  saveAs: 10_000,
  saveClosed: 8000,
  /** Confirm или вопрос «открыть файл?» после Save (большой файл пишется долго). */
  exported: 80_000,
  /** Preview закрылся (крестиком, затем WM_CLOSE). */
  previewClosed: 6000,
  /** Файл фиши дописан (размер не меняется). */
  fileStable: 30_000,
  /** Как часто писать в «Подробно» окна Betsy, пока ждём: Preview; ответ после Save. */
  beat: 5000,
  beatLong: 10_000,
} as const

/** Паузы оператора, с (до поправки `SPEED`): Betsy не успевает за мгновенными действиями. */
export const PAUSE = {
  /** Между опросами окон и элементов. */
  poll: 0.2,
  /** Курсор наведён — перед щелчком (меню DevExpress не принимают мгновенный щелчок). */
  hover: 0.4,
  /** После щелчка. */
  click: 0.3,
  /** Шаг движения курсора по меню. */
  move: 0.2,
  /** Окно выведено вперёд, диалог закрыт — дать перерисоваться. */
  settle: 0.3,
  /** Курсор ушёл с доски — ячейка под ним перерисовалась без подсветки, можно снимать цвета. */
  board: 0.15,
  /** Preview — вперёд перед меню File. */
  focus: 0.5,
  /** Preview открылся — перед экспортом. */
  preview: 1.5,
  /** Путь вписан в поле — перед проверкой. */
  field: 0.4,
  /** Страница отчёта или списка перелистнута. */
  page: 0.4,
  list: 0.3,
  /** Между замерами размера файла. */
  file: 0.5,
} as const

/** Доля пауз оператора: Betsy успевает, а печать не тянется (run.py: 0.4, медленный режим — 1). */
export const SPEED = 0.4
