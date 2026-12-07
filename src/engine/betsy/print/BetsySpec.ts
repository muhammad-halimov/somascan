/**
 * Betsy (BETSY.NET, английский интерфейс) и диалоги Windows глазами `BetsyUi`: заголовки окон, имена меню, полей
 * и кнопок, AutomationId таблиц, тексты строки состояния и ячеек — всё, по чему программа их находит, — и сколько
 * чего ждать; для проверок выделенного (`SelectionChecks`) — колонки отчётов Betsy, для печати (`BetsyPrinter`) —
 * шаблоны фиши и сроки шагов. Другая версия или язык Betsy, медленный компьютер — правится здесь, а не по коду.
 *
 * Сроки и паузы — как в run.py: сроки ожидания — в мс, паузы оператора — в секундах до поправки `SPEED`.
 */
import type { FisaKind } from '@/shared/protocol'
import type { BetsyReportKind, PrintStep } from './BetsyDesk'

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
 * Главное окно: доска (AutomationId таблицы и её название в Betsy — для ошибок), строка состояния внизу (не выше,
 * пикселей), большие контейнеры — строку состояния, кнопку Print и доску ищем, не заходя внутрь них (в доске —
 * тысячи ячеек) — и размер, меньше которого окно считается свёрнутым (места элементов тогда ничего не значат).
 */
export const MAIN = {
  board: 'ppcGridControl',
  name: 'Planning Board',
  statusBand: 80,
  containers: ['Table', 'DataGrid', 'List', 'Tree'],
  minSize: 200,
} as const

/** Выделение в строке состояния: «Pcs: 10». */
export const STATUS_PCS = /Pcs:\s*(\d+)/

/** Снимок ячеек доски, пиксели: поле внутри ячейки, меньший размер (уже — за краем доски) и шаг точек снимка. */
export const BOARD_CELL = {
  inset: 3,
  min: [8, 6],
  step: [4, 3],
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

/** Отчёт Betsy. */
export interface ReportSpec {
  /** Пункт меню Print. */
  menu: string
  /** Конец заголовка окна (и название отчёта в проверках). */
  title: string
  /** AutomationId таблицы; нет — первая таблица окна. */
  grid: string | null
  /** Колонки, которые должны совпадать у каждого выделенного элемента. */
  same: readonly string[]
}

/** Отчёты о выделенных элементах. */
export const REPORTS: Record<BetsyReportKind, ReportSpec> = {
  reinforcement: {
    menu: 'Reinforcement order',
    title: 'Reinforcement Order',
    grid: 'gridControl',
    same: ['Project No', 'Element', 'Description', 'PlasaKG', 'LaminatKG', 'ToronKG'],
  },
  production: {
    menu: 'Production order',
    title: 'Production Order',
    grid: null,
    same: ['Project Name', 'Element', 'Description', 'C1', 'Vol'],
  },
}

/** Ячейка таблицы отчёта: «<колонка> row <номер строки>». */
export const REPORT_CELL = /^(.+) row (\d+)$/

/**
 * Колонки отчётов в проверках: изделие (в обоих отчётах), серия «628 of 700» (Production order), торон, кг
 * (Reinforcement order: больше нуля — преднапряжённый элемент), колонки-числа (пусто — ноль).
 */
export const REPORT_COLUMNS = {
  element: 'Element',
  serial: 'Sr No',
  toron: 'ToronKG',
  numbers: ['PlasaKG', 'LaminatKG', 'ToronKG', 'Vol', 'Qty'],
} as const

/** Шаблоны фиши в Betsy («Label-Layout»). */
export const FISA_TEMPLATES: Record<FisaKind, string> = {
  armat: 'Fisa Produs elem din Beton Armat TM',
  prec: 'Fisa Produs elem din Beton Prec TM',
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
 * правее левого края; всплывающее окно меньше `popup` — не окно; кнопки полосы прокрутки — у неподвижного края.
 */
export const OFFSETS = {
  arrow: 8,
  submenu: 12,
  submenuArrow: 6,
  submenuItem: 15,
  popup: 5,
  /** От неподвижного края кнопки полосы прокрутки («Page Down» — нижнего, «Page Up» — верхнего). */
  scrollEdge: 4,
} as const

/** Сколько раз листать: отчёт, доску (в каждую сторону), список шаблонов вниз, затем вверх. */
export const PAGES = {
  report: 40,
  board: 30,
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
  /**
   * Таблица перелистнута (видимое сменилось): Betsy при прокрутке подвисает на несколько секунд; доска
   * дорисована после прокрутки (два снимка подряд совпали).
   */
  scroll: 20_000,
  boardPaint: 5000,
  /** Прокрутка дольше — в «Подробно»: Betsy подвисал. */
  slowScroll: 1500,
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
  /** Между снимками доски после прокрутки: дорисована ли. */
  boardPaint: 0.6,
  /** Preview — вперёд перед меню File. */
  focus: 0.5,
  /** Preview открылся — перед экспортом. */
  preview: 1.5,
  /** Путь вписан в поле — перед проверкой. */
  field: 0.4,
  /** Между замерами размера файла. */
  file: 0.5,
} as const

/** Пауза оператора не короче, мс (после поправки `SPEED`). */
export const PAUSE_MIN_MS = 50

/** Esc закрывает одно всплывающее меню: сколько раз нажимать, пока они не закроются. */
export const POPUP_ESCAPES = 4

/** Доля пауз оператора: Betsy успевает, а печать не тянется (run.py: 0.4, медленный режим — 1). */
export const SPEED = 0.4

/**
 * Сколько может длиться шаг печати, с (как сторож шагов run.py); запуск драйвера — с его сборкой в первый раз.
 * Ожидание подтверждения записи (запасной запуск) — без срока: оператор читает вопрос, Betsy не трогается.
 */
export const STEP_LIMITS: Record<PrintStep, number> = {
  driver: 150,
  prepare: 90,
  standby: Infinity,
  attach: 30,
  selection: 30,
  board: 180,
  reinforcement: 90,
  production: 90,
  template: 60,
  printLabel: 120,
  previewFile: 40,
  exportDocx: 60,
  exportOptions: 60,
  saveAs: 60,
  confirmSave: 90,
  openQuestion: 90,
  checkFile: 40,
  closePreview: 40,
}

/** Как часто сторож смотрит на шаг, мс. */
export const WATCH_MS = 500
