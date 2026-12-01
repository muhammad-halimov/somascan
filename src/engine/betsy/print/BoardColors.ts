/**
 * Цвета ячеек доски Betsy (`ppcGridControl`): состояние элемента — цветом ячейки, выделение — тёмным слоем
 * поверх (`0.3 × цвет + (14, 42, 70)`). По основному цвету ячейки видно и состояние, и выделена ли она.
 *
 * РИСК: цвета — как у Betsy сейчас; другая палитра или тема Windows — ячейки не узнаются («?»), проверка
 * «все выделенные зелёные» не проходит (печати нет).
 */

/** Цвет пикселя. */
export type Rgb = readonly [number, number, number]

/** Состояния ячеек по цвету. «green» — готов к печати. */
export const BOARD_PALETTE = {
  green: [0, 128, 0],
  yellow: [255, 255, 0],
  red: [255, 0, 0],
  empty: [255, 255, 255],
  emptyLight: [255, 255, 225],
  grey: [170, 170, 170],
} as const satisfies Record<string, Rgb>

/** Состояние ячейки: из палитры или «?» — цвет не узнан. */
export type CellState = keyof typeof BOARD_PALETTE | 'unknown'

/** Слой выделения: цвет = `SELECTION_ALPHA × исходный + SELECTION_SHADE`. */
const SELECTION_ALPHA = 0.3
const SELECTION_SHADE: Rgb = [14, 42, 70]
/** Допуск совпадения: без выделения и исходного цвета под выделением. */
const PLAIN_TOLERANCE = 12
const SELECTED_TOLERANCE = 40
/** Исходный цвет под выделением — в этих пределах (иначе это не слой выделения). */
const BASE_RANGE = [-30, 285] as const

/** Цвет ячейки: состояние и выделена ли. */
export interface CellColor {
  state: CellState
  selected: boolean
}

const near = (a: readonly number[], b: Rgb, tolerance: number) => a.every((v, i) => Math.abs(v - b[i]!) <= tolerance)

/** Ближайшее состояние палитры или `null`. */
function paletteState(rgb: readonly number[], tolerance: number): CellState | null {
  const found = (Object.entries(BOARD_PALETTE) as Array<[keyof typeof BOARD_PALETTE, Rgb]>).find(([, p]) => near(rgb, p, tolerance))
  return found ? found[0] : null
}

/** Состояние ячейки по её основному цвету: без выделения — палитра как есть, с выделением — цвет под слоем. */
export function classifyCell(rgb: Rgb): CellColor {
  const plain = paletteState(rgb, PLAIN_TOLERANCE)
  if (plain) return { state: plain, selected: false }
  const base = rgb.map((v, i) => (v - SELECTION_SHADE[i]!) / SELECTION_ALPHA)
  if (!base.every((v) => v >= BASE_RANGE[0] && v <= BASE_RANGE[1])) return { state: 'unknown', selected: false }
  return { state: paletteState(base, SELECTED_TOLERANCE) ?? 'unknown', selected: true }
}
