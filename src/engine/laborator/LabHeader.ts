/**
 * Шапка таблицы лаборатории по тексту первых строк листов — без разбора всей книги. Так её находят и движок
 * (`LaboratorBook.layout`), и проверка таблицы на вкладке «Хранилище» (главный процесс читает только первые
 * строки книги, `host/workbookHead`): обе сверяют таблицу одинаково.
 *
 * Лист — тот, где в первых `HEADER_ROWS` строках есть шапка с «Rc decofr.»; правее — «Rci transf.» и «Rc transf.».
 * Таблица читается как есть: прочность, номер бюллетеня и дата результата — в одной ячейке
 * («33.3↵1158B/03.11.2026», `LaboratorBook.parseResult`). «Rci transf.» и «Rc transf.» заполняются одинаково:
 * результат для фиши берётся из второй («Rc transf.»).
 *
 * Таблица, которую прежде разделила миграция (справа от колонки результата — «Nr.bul.»), не читается: ошибка
 * с причиной — вернуть оригинал.
 *
 * Слова и заголовки шапки — в одной таблице (`LAB_HEADERS`, у колонок элемента — `ELEMENT_HEADERS`).
 *
 * РИСК: колонки находятся по словам шапки («decofr», «transf», «denum», «simbol», «seria»): переименованная шапка —
 * таблица не узнаётся (ошибка с причиной).
 */
import { LAB_TITLES } from '@/shared/laborator'
import { message, MessageError } from '@/shared/messages'
import { cleanText } from '@/shared/names'
import type { Scalar } from '../Cells'

/** Сколько первых строк листа просматривается в поисках шапки. */
export const HEADER_ROWS = 20

/** Первые строки листа: номер строки → номер колонки → текст ячейки как есть (с переносами строк). */
export interface SheetHead {
  name: string
  rows: ReadonlyMap<number, ReadonlyMap<number, string>>
}

/** Колонка шапки: слово, по которому она находится (без регистра), и заголовок — как в таблице. */
export interface HeaderWord {
  word: string
  title: string
}

/**
 * Шапка результатов: «Rc decofr.», «Rc transf.» («Rci transf.» и «Rc transf.» — обе со словом, берётся вторая);
 * «Nr.bul.» справа от них — признак таблицы, разделённой прежней миграцией.
 */
export const LAB_HEADERS = {
  decofr: { word: 'decofr', title: LAB_TITLES.decofr },
  transf: { word: 'transf', title: LAB_TITLES.transf },
  bulletin: { word: 'nr.bul', title: LAB_TITLES.bulletin },
} as const satisfies Record<string, HeaderWord>

/** Результат лаборатории для фиши Betsy: армированный элемент — «Rc decofr.», преднапряжённый — «Rc transf.». */
export type LabSource = 'decofr' | 'transf'

/** Названия колонок результата — как в шапке таблицы. */
export const LAB_SOURCES: Record<LabSource, string> = {
  decofr: LAB_HEADERS.decofr.title,
  transf: LAB_HEADERS.transf.title,
}

/**
 * Колонки элемента (номер колонки, 0 — нет): по ним запись лаборатории находится для фиши Betsy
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
  /** Колонка «Rc decofr.». */
  decofr: number
  /** Колонка «Rc transf.» (вторая из «Rci transf.» и «Rc transf.»); 0 — колонки нет. */
  transf: number
  /** Колонки элемента. */
  element: ElementColumns
}

/** Текст шапки для сравнения: без регистра и лишних пробелов. */
const norm = (value: unknown) => cleanText(value).toLowerCase()

/** Первые `limit` строк листа текстом (даты — не шапка, пропускаются): для `findHeader`. */
export function headRows(rows: ReadonlyMap<number, ReadonlyMap<number, Scalar>>, limit = HEADER_ROWS): Map<number, Map<number, string>> {
  const out = new Map<number, Map<number, string>>()
  for (const [r, cells] of rows) {
    if (r > limit) continue
    const texts = new Map<number, string>()
    for (const [c, value] of cells) if (value !== null && !(value instanceof Date)) texts.set(c, String(value))
    if (texts.size) out.set(r, texts)
  }
  return out
}

/**
 * Находит шапку и колонки.
 * @throws {MessageError} Шапки нет (`laborator.noHeader`) или таблица разделена прежней миграцией (`laborator.split`).
 */
export function findHeader(sheets: readonly SheetHead[]): LabHeader {
  for (const [index, sheet] of sheets.entries()) {
    for (let r = 1; r <= HEADER_ROWS; r++) {
      const row = sheet.rows.get(r)
      if (!row) continue
      const head = (c: number) => norm(row.get(c) ?? '')
      const columns = [...row.keys()].sort((a, b) => a - b)
      const decofr = columns.find((c) => head(c).includes(LAB_HEADERS.decofr.word)) ?? 0
      if (!decofr) continue
      const transf = columns.filter((c) => head(c).includes(LAB_HEADERS.transf.word)).at(-1) ?? 0
      // разделённая прежде: «Rc decofr. | Nr.bul. | Data» — результат уже не в одной ячейке
      const split = [decofr, transf].find((c) => c && head(c + 1).startsWith(LAB_HEADERS.bulletin.word))
      if (split) throw new MessageError(message('laborator.split', { column: split === decofr ? LAB_SOURCES.decofr : LAB_SOURCES.transf }))
      const find = (key: keyof ElementColumns) => columns.find((c) => head(c).includes(ELEMENT_HEADERS[key].word)) ?? 0
      const element: ElementColumns = { name: find('name'), symbol: find('symbol'), series: find('series') }
      return { sheet: index, header: r, decofr, transf, element }
    }
  }
  throw new MessageError(message('laborator.noHeader', { rows: HEADER_ROWS }))
}
