/**
 * Даты таблиц и документов: календарная дата (полночь UTC, как даты Excel), подпись «09.01.2026» и рабочие дни.
 *
 * Рабочие дни — понедельник–пятница: выходные (суббота и воскресенье) в сроках между датами таблиц не считаются
 * (окно «Data» результата лаборатории до «TURNAT LA» рапорта Betsy).
 */

/** Миллисекунд в сутках. */
const DAY_MS = 864e5

/** Дата «09.01.2026» / «09.01.26» (в UTC, как даты Excel) или `null`, если такого дня нет. */
export function calendarDate(day: string, month: string, year: string): Date | null {
  const y = year.length === 2 ? 2000 + Number(year) : Number(year)
  const date = new Date(Date.UTC(y, Number(month) - 1, Number(day)))
  return date.getUTCDate() === Number(day) && date.getUTCMonth() === Number(month) - 1 ? date : null
}

/** Дата текстом, как в таблице: «09.01.2026»; с разделителем «/» — как в рапорте Betsy: «09/01/2026». */
export const dateLabel = (date: Date, separator = '.'): string =>
  [String(date.getUTCDate()).padStart(2, '0'), String(date.getUTCMonth() + 1).padStart(2, '0'), date.getUTCFullYear()].join(separator)

/** Дата из значения ячейки: дата Excel (её день по UTC) или текст «02.11.2026» / «02/11/2026»; иначе `null`. */
export function dateOf(value: unknown): Date | null {
  if (value instanceof Date) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()))
  const m = /^\s*(\d{1,2})[./](\d{1,2})[./](\d{4})\s*$/.exec(String(value ?? ''))
  return m ? calendarDate(m[1]!, m[2]!, m[3]!) : null
}

/** Суббота или воскресенье. */
export const isWeekend = (date: Date): boolean => date.getUTCDay() === 0 || date.getUTCDay() === 6

/**
 * Сколько рабочих дней после `from` по `to` включительно: пятница → понедельник — 1, тот же день — 0.
 * `to` раньше `from` — число со знаком минус.
 */
export function workdaysBetween(from: Date, to: Date): number {
  const days = Math.round((to.getTime() - from.getTime()) / DAY_MS)
  if (days < 0) return -workdaysBetween(to, from)
  const weeks = Math.floor(days / 7)
  let count = weeks * 5
  for (let i = weeks * 7 + 1; i <= days; i++) if (!isWeekend(new Date(from.getTime() + i * DAY_MS))) count++
  return count
}

/** Самая ранняя дата, от которой до `to` не больше `workdays` рабочих дней (начало окна срока). */
export function workdaysBefore(to: Date, workdays: number): Date {
  let date = to
  for (;;) {
    const prev = new Date(date.getTime() - DAY_MS)
    if (workdaysBetween(prev, to) > workdays) return date
    date = prev
  }
}
