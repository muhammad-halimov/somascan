/**
 * Шапка таблицы лаборатории по тексту первых строк листов — без ExcelJS. Так её находят и движок
 * (`LaboratorBook.layout`), и проверка таблицы на вкладке «Хранилище» (главный процесс читает только первые
 * строки книги, `host/workbookHead`): обе сверяют таблицу одинаково.
 *
 * Лист — тот, где в первых `HEADER_ROWS` строках есть шапка с «Rc decofr.»; правее — «Rci transf.» и «Rc transf.»,
 * через несколько колонок — «Rc 28 zile» и справа от неё колонка бюллетеня. Прежний вид (бюллетень и дата в одной
 * ячейке с прочностью) — колонки, которые делит миграция (`splits`); разделённый — справа от «Rc decofr.»
 * и «Rc transf.» стоят «Nr.bul.» и «Data».
 *
 * «Rci transf.» и «Rc transf.» заполняются одинаково: результат для фиши — во второй («Rc transf.»), её делит
 * миграция; первая остаётся как есть.
 *
 * Слова и заголовки шапки — в одной таблице (`LAB_HEADERS`, у колонок элемента — `ELEMENT_HEADERS`); колонки
 * результата «прочность | Nr.bul. | Data» — `resultColumns`.
 *
 * РИСК: колонки находятся по словам шапки («decofr», «transf», «28 zile», «Nr.bul», «Data»): переименованная
 * шапка — таблица не узнаётся (ошибка с причиной).
 */
import { LAB_TITLES } from '@/shared/laborator'
import { message, MessageError } from '@/shared/messages'
import { cleanText } from '@/shared/names'

/** Сколько первых строк листа просматривается в поисках шапки. */
export const HEADER_ROWS = 20

/** Первые строки листа: номер строки → номер колонки → текст ячейки как есть (с переносами строк). */
export interface SheetHead {
  name: string
  rows: ReadonlyMap<number, ReadonlyMap<number, string>>
}

/** Колонка, которая делится. */
export interface SplitColumn {
  /** Номер колонки в прежнем виде. */
  column: number
  /** Название для журнала: «Rc decofr.», «Rc transf.», «Rc 28 zile». */
  title: string
  /**
   * Прочность в той же ячейке («Rc decofr.», «Rc transf.»): колонка остаётся прочностью, справа появляются
   * «Nr.bul.» и «Data». Иначе это колонка бюллетеня справа от «Rc 28 zile»: она становится «Nr.bul.», справа
   * появляется «Data».
   */
  withValue: boolean
}

/** Колонка шапки: слово, по которому она находится (без регистра), и заголовок — как в таблице. */
export interface HeaderWord {
  word: string
  title: string
}

/**
 * Шапка результатов: «Rc decofr.», «Rc transf.», «Rc 28 zile»; справа от разделённой колонки результата —
 * «Nr.bul.» и «Data» (их заголовки пишет миграция).
 */
export const LAB_HEADERS = {
  decofr: { word: 'decofr', title: LAB_TITLES.decofr },
  /** «Rci transf.» и «Rc transf.» — обе со словом, берётся вторая. */
  transf: { word: 'transf', title: LAB_TITLES.transf },
  day28: { word: '28 zile', title: LAB_TITLES.day28 },
  bulletin: { word: 'nr.bul', title: LAB_TITLES.bulletin },
  date: { word: 'data', title: LAB_TITLES.date },
} as const satisfies Record<string, HeaderWord>

/**
 * Результат лаборатории для фиши Betsy: прочность, справа от неё «Nr.bul.» и «Data» (в разделённой таблице).
 * Армированный элемент — «Rc decofr.», преднапряжённый — «Rc transf.».
 */
export type LabSource = 'decofr' | 'transf'

/** Названия колонок результата — как в шапке таблицы. */
export const LAB_SOURCES: Record<LabSource, string> = {
  decofr: LAB_HEADERS.decofr.title,
  transf: LAB_HEADERS.transf.title,
}

/** Колонки результата в разделённой таблице: прочность (`null` — без неё), «Nr.bul.», «Data». */
export interface ResultColumns {
  value: number | null
  bulletin: number
  date: number
}

/**
 * Колонки результата в разделённой таблице: `column` — прочность, справа «Nr.bul.» и «Data»; без прочности
 * (`withValue = false`, колонка бюллетеня справа от «Rc 28 zile») `column` — сама «Nr.bul.», справа «Data».
 */
export function resultColumns(column: number): ResultColumns & { value: number }
export function resultColumns(column: number, withValue: boolean): ResultColumns
export function resultColumns(column: number, withValue = true): ResultColumns {
  return withValue ? { value: column, bulletin: column + 1, date: column + 2 } : { value: null, bulletin: column, date: column + 1 }
}

/**
 * Колонки элемента (номер колонки, 0 — нет): по ним запись лаборатории находится для рапорта Betsy
 * (`laborator/LabMatch`).
 */
export interface ElementColumns {
  /** «Denum elem. pref.»: «PREDALE POD PO 08». */
  name: number
  /** «Simbol Element Prefabricat»: «TIP 1». */
  symbol: number
  /** «Seria elem Prefabricat»: «92/8752-P-1-628÷650». */
  series: number
}

/** Колонки элемента: слово шапки, по которому колонка находится, и её название (для журнала). */
export const ELEMENT_HEADERS: Record<keyof ElementColumns, HeaderWord> = {
  name: { word: 'denum', title: 'Denum elem. pref.' },
  symbol: { word: 'simbol', title: 'Simbol Element Prefabricat' },
  series: { word: 'seria', title: 'Seria elem Prefabricat' },
}

/** Где шапка и колонки таблицы. */
export interface LabHeader {
  /** Номер листа в списке. */
  sheet: number
  /** Строка шапки. */
  header: number
  /** Колонка «Rc decofr.» в таблице как она есть: в разделённой справа от неё — «Nr.bul.» и «Data». */
  decofr: number
  /** Колонка «Rc transf.» (вторая из «Rci transf.» и «Rc transf.»), так же; 0 — колонки нет. */
  transf: number
  /** Колонки, которые ещё не разделены, по возрастанию; пусто — таблица уже разделена. */
  splits: SplitColumn[]
  /** Колонки элемента. */
  element: ElementColumns
}

/** Текст шапки для сравнения: без регистра и лишних пробелов. */
const norm = (value: unknown) => cleanText(value).toLowerCase()

/** Первая строка заголовка: «Rc decofr.↵Nr.bul./↵Data» → «Rc decofr.». */
const firstLine = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''

/**
 * Находит шапку и колонки.
 * @throws {MessageError} Шапки нет или она не похожа ни на прежний, ни на разделённый вид.
 */
export function findHeader(sheets: readonly SheetHead[]): LabHeader {
  for (const [index, sheet] of sheets.entries()) {
    for (let r = 1; r <= HEADER_ROWS; r++) {
      const row = sheet.rows.get(r)
      if (!row) continue
      const raw = (c: number) => row.get(c) ?? ''
      const head = (c: number) => norm(raw(c))
      const columns = [...row.keys()].sort((a, b) => a - b)
      const decofr = columns.find((c) => head(c).includes(LAB_HEADERS.decofr.word)) ?? 0
      if (!decofr) continue
      const day28 = columns.find((c) => head(c).includes(LAB_HEADERS.day28.word)) ?? 0
      // справа от «Rc 28 zile» — колонка бюллетеня
      const bulletin = day28 + 1
      if (!day28 || !head(bulletin).includes(LAB_HEADERS.bulletin.word)) throw new MessageError(message('laborator.no28', { row: r }))
      const transf = columns.filter((c) => head(c).includes(LAB_HEADERS.transf.word)).at(-1) ?? 0
      const splits: SplitColumn[] = []
      // прежний вид: «Rc decofr. Nr.bul./ Data» в одной шапке; разделённый — «Rc decofr.», справа «Nr.bul.»
      for (const column of [decofr, transf].filter(Boolean)) {
        if (head(column).includes(LAB_HEADERS.bulletin.word)) splits.push({ column, title: firstLine(raw(column)), withValue: true })
        else if (!head(resultColumns(column).bulletin).startsWith(LAB_HEADERS.bulletin.word)) throw new MessageError(message('laborator.layout', { row: r }))
      }
      // прежний вид: «Nr.bul./Data»; разделённый — «Nr.bul.», справа «Data»
      if (head(bulletin).includes(LAB_HEADERS.date.word)) splits.push({ column: bulletin, title: firstLine(raw(day28)), withValue: false })
      else if (!head(resultColumns(bulletin, false).date).startsWith(LAB_HEADERS.date.word)) throw new MessageError(message('laborator.layout', { row: r }))
      const find = (key: keyof ElementColumns) => columns.find((c) => head(c).includes(ELEMENT_HEADERS[key].word)) ?? 0
      const element: ElementColumns = { name: find('name'), symbol: find('symbol'), series: find('series') }
      return { sheet: index, header: r, decofr, transf, splits: splits.sort((a, b) => a.column - b.column), element }
    }
  }
  throw new MessageError(message('laborator.noHeader', { rows: HEADER_ROWS }))
}
