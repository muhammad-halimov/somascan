/**
 * Форма плавки (Bobina — катушка, Bara — прутки) и ключ группы плавок «Ø|форма» — одни на Probe, Consum, Sarjele
 * и распределение по плавкам.
 *
 * Подписи формы в книгах разбираются по-разному, и это нарочно:
 *   - `exact` — подпись целиком («Bara», «BOBINA»): колонка Model в блоках Sarjele, где рядом бывают коды и чужой текст;
 *   - `contains` — подпись содержит «bob» / «bar» («BOBINA Ø8», «bare»): шапка Consum и история списаний Sarjele.
 *
 * РИСК: в Consum всё, что не «bob…», считается прутком (`parseHeatForm(…, 'contains') ?? 'Bara'`): опечатка в шапке
 * незаметно меняет форму.
 */

/** Форма плавки. */
export type HeatForm = 'Bobina' | 'Bara'

/** Как сравнивать подпись формы: целиком или по вхождению «bob» / «bar». */
export type HeatFormMatch = 'exact' | 'contains'

/** Форма по подписи (без учёта регистра) или `null`, если подпись не форма. */
export function parseHeatForm(label: string, match: HeatFormMatch = 'exact'): HeatForm | null {
  if (match === 'exact') return /^bobina$/i.test(label) ? 'Bobina' : /^bara$/i.test(label) ? 'Bara' : null
  return /bob/i.test(label) ? 'Bobina' : /bar/i.test(label) ? 'Bara' : null
}

/** Ключ группы плавок одного диаметра и формы: «25|Bara». */
export const heatGroupKey = (dia: number | null, form: string): string => `${dia}|${form}`
