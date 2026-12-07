/**
 * Номера коротко: подряд — диапазоном, остальные — через запятую: [636667…636734] → «636667–636734»,
 * [1, 2, 3, 5, 7, 8] → «1–3, 5, 7–8». Для журнала и окна (DoP элементов фиши).
 */

/** Номера коротко (по возрастанию, без повторов). */
export function rangeText(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++
    parts.push(j > i ? `${sorted[i]}–${sorted[j]}` : String(sorted[i]))
    i = j + 1
  }
  return parts.join(', ')
}
