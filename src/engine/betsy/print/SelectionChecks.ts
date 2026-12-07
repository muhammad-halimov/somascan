/**
 * Проверки выделенного на доске Betsy перед печатью фиши — все жёсткие: любая не пройдена — печати нет.
 *
 *   доска                выделено Pcs ≥ 1; выделенных ячеек столько же; все выделенные — зелёные; доска не
 *                        перекрыта другими окнами;
 *   Reinforcement order  строк = Pcs; у каждой одинаковые Project No, Element, Description, PlasaKG, LaminatKG,
 *                        ToronKG;
 *   Production order     строк = Pcs; у каждой одинаковые Project Name, Element, Description, C1, Vol; Element —
 *                        тот же, что в Reinforcement order; «Sr No» («628 of 700») прочитан у каждой, без повторов,
 *                        строго подряд, из одной партии («of N»).
 *
 * Проверки доски (`checkBoard`) известны сразу после её снимка: не пройдена — отчёты Betsy не открываются.
 * Тип фиши — по ToronKG: больше нуля — преднапряжённый («Prec»), иначе — армированный («Armat»).
 * Названия отчётов и колонок — в `BetsySpec` (`REPORTS`, `REPORT_COLUMNS`).
 */
import { message, type Message } from '@/shared/messages'
import { rangeText } from '@/shared/ranges'
import type { FisaKind } from '@/shared/protocol'
import { REPORT_COLUMNS, REPORTS } from './BetsySpec'
import type { CellState } from './BoardColors'

export type { FisaKind } from '@/shared/protocol'

/** Выделенное на доске. */
export interface BoardSelection {
  /** Выделенные ячейки: текст ячейки и состояние по цвету. */
  selected: ReadonlyArray<{ name: string; state: CellState }>
  /**
   * Ячеек, перекрытых другими окнами (их цвет не виден), среди которых могут быть выделенные: когда все выделенные
   * (`Pcs`) найдены, перекрытые — не выделенные, и здесь 0.
   */
  covered: number
}

/** Строка отчёта Betsy: колонка → значение. */
export type ReportRow = Readonly<Record<string, string>>

/** Что прочитано в Betsy. */
export interface SelectionFacts {
  /** «Pcs» строки состояния Betsy. */
  pcs: number
  board: BoardSelection
  reinforcement: readonly ReportRow[]
  production: readonly ReportRow[]
}

/** Проверка: пройдена ли и что проверялось. */
export interface SelectionCheck {
  ok: boolean
  msg: Message
}

/** Итог проверок. */
export interface SelectionVerdict {
  checks: SelectionCheck[]
  passed: boolean
  kind: FisaKind
  /** Изделие («Element»). */
  element: string
  /** Серии («Sr No») по возрастанию. */
  series: number[]
}

/** Колонки-числа: пусто — ноль. */
const NUMBER_COLUMNS: ReadonlySet<string> = new Set(REPORT_COLUMNS.numbers)

/** Число из текста Betsy: «12,5», «1,234.50»; пусто или не число — `null`. */
export function parseNumber(text: string | undefined): number | null {
  let v = (text ?? '').replace(/\s+/g, '')
  if (!v) return null
  if (v.includes(',') && v.includes('.')) v = v.replace(/,/g, '')
  const n = Number(v.replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

/** Значение для сравнения: число — до тысячных, иначе текст без пробелов по краям. */
function normalize(text: string | undefined): string | number {
  const n = parseNumber(text)
  return n === null ? (text ?? '').trim() : Math.round(n * 1000) / 1000
}

/** Разные значения колонки у строк (числовая колонка: пусто — ноль). */
function columnValues(rows: readonly ReportRow[], column: string): string[] {
  const values = rows.map((r) => {
    const v = normalize(r[column])
    return NUMBER_COLUMNS.has(column) ? (v === '' ? 0 : v) : v
  })
  return [...new Set(values.map(String))].sort()
}

/** Целое число Betsy (шаблон регулярного выражения): тысячи — через запятую, точку или пробел («1,021»), иначе подряд. */
export const INTEGER = String.raw`\d{1,3}(?:[,.\s\u00a0]\d{3})+|\d+`
const WHOLE_INTEGER = new RegExp(`^\\s*(?:${INTEGER})\\s*$`)

/** Целое число Betsy («1,021» → 1021, «968» → 968); не целое — `null`. */
export function parseInteger(text: string): number | null {
  return WHOLE_INTEGER.test(text) ? Number(text.replace(/\D/g, '')) : null
}

/** «Sr No» строки: «628 of 700», «1,021 of 1,242» → серия и партия; иначе `null`. */
const SR_NO = new RegExp(`^\\s*(${INTEGER})\\s*of\\s*(${INTEGER})`)
const serialOf = (row: ReportRow) => {
  const m = SR_NO.exec(row[REPORT_COLUMNS.serial] ?? '')
  return m ? { serie: parseInteger(m[1]!)!, batch: parseInteger(m[2]!)! } : null
}

/** Подряд ли без повторов: [628, 629, 630]. */
const consecutive = (sorted: readonly number[]) => sorted.length > 0 && sorted.every((n, i) => n === sorted[0]! + i)

/** Значения списком: «628, 629»; пусто — «—». */
const list = (xs: readonly (string | number)[]) => xs.join(', ') || '—'

/** Проверки доски: Pcs ≥ 1, доска не перекрыта, выделенных ячеек — Pcs, все выделенные — зелёные. */
export function checkBoard(pcs: number, board: BoardSelection): SelectionCheck[] {
  const notGreen = board.selected.filter((c) => c.state !== 'green').map((c) => c.name)
  return [
    { ok: pcs >= 1, msg: message('betsyPrint.check.pcs', { n: pcs }) },
    { ok: board.covered === 0, msg: message('betsyPrint.check.covered', { n: board.covered }) },
    { ok: board.selected.length === pcs, msg: message('betsyPrint.check.cells', { cells: board.selected.length, pcs }) },
    { ok: board.selected.length > 0 && !notGreen.length, msg: message('betsyPrint.check.green', { bad: list(notGreen) }) },
  ]
}

/** Проверяет выделенное (см. описание модуля). */
export function checkSelection(facts: SelectionFacts): SelectionVerdict {
  const { pcs, board, reinforcement: ro, production: po } = facts
  const checks: SelectionCheck[] = checkBoard(pcs, board)
  const check = (ok: boolean, msg: Message) => checks.push({ ok, msg })

  const same = (report: string, rows: readonly ReportRow[], columns: readonly string[]) => {
    check(rows.length === pcs, message('betsyPrint.check.rows', { report, rows: rows.length, pcs }))
    for (const column of columns) {
      const values = columnValues(rows, column)
      check(rows.length > 0 && values.length === 1, message('betsyPrint.check.same', { report, column, values: list(values) }))
    }
  }
  same(REPORTS.reinforcement.title, ro, REPORTS.reinforcement.same)
  same(REPORTS.production.title, po, REPORTS.production.same)
  const [elementRo, elementPo] = [columnValues(ro, REPORT_COLUMNS.element), columnValues(po, REPORT_COLUMNS.element)]
  check(list(elementRo) === list(elementPo), message('betsyPrint.check.element', { ro: list(elementRo), po: list(elementPo) }))

  const serials = po.map(serialOf).filter((s): s is NonNullable<typeof s> => s !== null)
  const series = serials.map((s) => s.serie).sort((a, b) => a - b)
  const batches = [...new Set(serials.map((s) => s.batch))].sort((a, b) => a - b)
  check(serials.length === po.length, message('betsyPrint.check.srRead', { read: serials.length, rows: po.length }))
  // серии коротко — диапазонами: «968–1035», а не 68 чисел
  check(new Set(series).size === series.length, message('betsyPrint.check.srUnique', { series: rangeText(series) || '—' }))
  check(consecutive(series), message('betsyPrint.check.srConsecutive', { series: rangeText(series) || '—' }))
  check(batches.length === 1, message('betsyPrint.check.srBatch', { batches: list(batches) }))

  const toron = Number(columnValues(ro, REPORT_COLUMNS.toron)[0] ?? 0)
  return { checks, passed: checks.every((c) => c.ok), kind: toron > 0 ? 'prec' : 'armat', element: elementRo[0] ?? '', series }
}
