/**
 * ID элемента («NI-0004»): буквы проекта, дефис, номер из четырёх цифр. Стоит в Consum (колонка «ID sync»),
 * у заголовка блока Sarjele и в реестре ID.
 *
 * Буквы даёт `idPrefix` из `@/shared/names` (1–3 буквы) — формат держится только вместе с ним.
 * РИСК: номер после 9999 получит пятую цифру и перестанет узнаваться как ID (`ELEMENT_ID`).
 */

/** Цифр в номере. */
const DIGITS = 4

/** ID элемента: 1–3 буквы, дефис, 4 цифры. */
export const ELEMENT_ID = /^[A-Z]{1,3}-\d{4}$/

/** ID по буквам проекта и номеру: («NI», 4) → «NI-0004». */
export const formatElementId = (prefix: string, n: number): string => `${prefix}-${String(n).padStart(DIGITS, '0')}`

/** Номер ID этого проекта («NI-0004» → 4) или `null`, если ID другого проекта. */
export const elementIdNumber = (id: string, prefix: string): number | null => (id.startsWith(prefix + '-') ? Number(id.slice(prefix.length + 1)) : null)
