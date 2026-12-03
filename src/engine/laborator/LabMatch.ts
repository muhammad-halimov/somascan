/**
 * Запись таблицы лаборатории для рапорта Betsy: строка элемента рапорта с результатом — «Rc decofr.» у армированного,
 * «Rc transf.» у преднапряжённого (колонку выбирает `BetsyWriter` по виду фиши).
 *
 * Строка подходит, если:
 *   - элемент тот же: «COD ELEMENT» рапорта («PO08-TIP1») — это «Simbol Element Prefabricat» строки («TIP 1»),
 *     перед ним — конец «Denum elem. pref.» («PREDALE POD PO 08»); пробелы, дефисы и точки не в счёт;
 *   - прочность, «Nr.bul.» и «Data» результата заполнены (прочность — число, дата — дата); пустые строки
 *     пропускаются;
 *   - «Data» результата — не позже «TURNAT LA» рапорта и не раньше, чем за `DATE_WINDOW_DAYS` рабочих дня до него
 *     (выходные не в счёт, `dates`): тот же элемент бетонируют почти каждый день, старые строки не подходят.
 *     «Data turn. elem.» не используется.
 *
 * Из подходящих лучшая — с серией рапорта в «Seria elem Prefabricat» («92/8752-P-1-628÷650» — серии 628…650;
 * у фиши контроля качества серии диапазоном — «968:982»), затем с номером проекта рапорта в начале серии, затем
 * с более поздней «Data», затем нижняя.
 *
 * РИСК: другой символ элемента в таблице и в рапорте (опечатка, «TIP1» против «TIP 2») — строка не находится,
 * в журнале — что искали.
 */
import { cellValue, cleanValueText, columnLetters, exactNumber, type Scalar } from '../Cells'
import { dateOf, workdaysBefore, workdaysBetween } from '../dates'
import { ELEMENT_HEADERS, resultColumns, type ElementColumns } from './LabHeader'
import type { LabLayout } from './LaboratorBook'

/** За сколько рабочих дней (выходные не в счёт) до «TURNAT LA» рапорта может быть «Data» результата. */
export const DATE_WINDOW_DAYS = 3

/** Что ищется: элемент рапорта Betsy («COD ELEMENT», «Serie», «PROIECT NR») и «TURNAT LA». */
export interface LabQuery {
  code: string
  serie: string
  project: string
  /** «TURNAT LA» (полночь UTC). */
  date: Date
}

/** Подходящая строка таблицы лаборатории. */
export interface LabMatch {
  row: number
  /** Ячейка прочности: «H3643». */
  cell: string
  value: number
  bulletin: string
  /** «Data» результата. */
  date: Date
  /** Сколько рабочих дней от «Data» до «TURNAT LA» рапорта (0…`DATE_WINDOW_DAYS`). */
  days: number
  /** Серия рапорта есть в «Seria elem Prefabricat». */
  serie: boolean
  /** Номер проекта рапорта — в начале «Seria elem Prefabricat». */
  project: boolean
}

/** Ключ элемента: заглавные, без пробелов, дефисов, точек и подчёркиваний («PO 08» → «PO08»). */
const key = (text: string) => text.toUpperCase().replace(/[\s\-_.]+/g, '')

/**
 * Элемент рапорта ли это: «COD ELEMENT» = конец названия + символ («PO08-TIP1» = «…PO 08» + «TIP 1») или сам символ.
 */
export function sameElement(code: string, name: string, symbol: string): boolean {
  const want = key(code)
  const sym = key(symbol)
  if (!want || !sym || !want.endsWith(sym)) return false
  const rest = want.slice(0, want.length - sym.length)
  return !rest || key(name).endsWith(rest)
}

/** Серии частями: «628», «628÷650», «968:982» → [от, до]; не серия — пропускается. */
function seriesRanges(parts: readonly string[]): Array<readonly [number, number]> {
  return parts.flatMap((part) => {
    const m = /^\s*(\d+)\s*(?:[÷:]\s*(\d+))?\s*$/.exec(part)
    const [from, to] = m ? [Number(m[1]), Number(m[2] ?? m[1])] : [0, 0]
    return from > 0 && to >= from ? [[from, to] as const] : []
  })
}

/**
 * Есть ли серия рапорта в «Seria elem Prefabricat»: серии — после последнего дефиса, через «;» или «,», диапазон —
 * через «÷» («628÷650»). Серия рапорта — число, несколько через «;», «,» или диапазон, как у фиши контроля качества
 * («968:982», «1:3, 5:7 [109]»): подходит, если хоть одна серия рапорта есть в строке.
 */
export function seriesContains(series: string, serie: string): boolean {
  const wanted = seriesRanges(serie.replace(/\s*([:÷])\s*/g, '$1').split(/[;,\s[\]]+/))
  if (!wanted.length) return false
  const ranges = seriesRanges(series.slice(series.lastIndexOf('-') + 1).split(/[;,]/))
  return wanted.some(([a, b]) => ranges.some(([from, to]) => a <= to && b >= from))
}

/** Номер проекта рапорта в начале серии: «92/8752-P-1-…» и «92/8752». */
export function sameProject(series: string, project: string): boolean {
  const want = project.replace(/\s+/g, '')
  const have = series.replace(/\s+/g, '')
  return !!want && have.startsWith(want) && (have.length === want.length || have[want.length] === '-')
}

/** Колонки элемента, которых нет в шапке (названия для журнала). */
export const missingColumns = (layout: LabLayout): string[] =>
  (Object.keys(ELEMENT_HEADERS) as Array<keyof ElementColumns>).filter((k) => !layout.element[k]).map((k) => ELEMENT_HEADERS[k].title)

/** Прочность для рапорта: как в таблице (формат «0.0»): 34 → «34.0», 33.25 → «33.25». */
export const valueLabel = (value: number): string => (Number.isInteger(value * 10) ? value.toFixed(1) : String(value))

/**
 * Подходящие строки — лучшая первой (см. описание модуля).
 * @param layout Таблица разделена, колонки элемента есть (`missingColumns` пуст).
 * @param column Колонка прочности результата («Rc decofr.», «Rc transf.»): справа — «Nr.bul.» и «Data».
 */
export function findLabMatches(layout: LabLayout, query: LabQuery, column: number): LabMatch[] {
  const { sheet, header } = layout
  const col = layout.element
  if (!query.code) return []
  // окно «Data»: от начала (за `DATE_WINDOW_DAYS` рабочих дней) по «TURNAT LA»; позже — не подходит, даже через выходные
  const [from, to] = [workdaysBefore(query.date, DATE_WINDOW_DAYS).getTime(), query.date.getTime()]
  const at = (row: number, column: number): Scalar => (column ? cellValue(sheet.getCell(row, column)) : null)
  const result = resultColumns(column)
  const out: LabMatch[] = []
  for (let row = header + 1; row <= sheet.rowCount; row++) {
    if (!sameElement(query.code, cleanValueText(at(row, col.name)), cleanValueText(at(row, col.symbol)))) continue
    // прочность — число или текст-число; неразделённая ячейка (текст) не подходит
    const value = exactNumber(at(row, result.value))
    const bulletin = cleanValueText(at(row, result.bulletin))
    const date = dateOf(at(row, result.date))
    if (value === null || !bulletin || !date || date.getTime() < from || date.getTime() > to) continue
    const series = cleanValueText(at(row, col.series))
    out.push({ row, cell: `${columnLetters(column)}${row}`, value, bulletin, date, days: workdaysBetween(date, query.date), serie: seriesContains(series, query.serie), project: sameProject(series, query.project) })
  }
  const rank = (m: LabMatch) => [Number(m.serie), Number(m.project), -m.days, m.row]
  return out.sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)]
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i]! - ra[i]!
    return 0
  })
}
