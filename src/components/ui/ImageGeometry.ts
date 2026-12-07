/**
 * Геометрия просмотра изображения (`ImageViewer`) — как просмотр фото мобильного приложения (ветка main,
 * `PhotoGeometry`), без поворота: вписывание в рамку, границы перетаскивания и масштаб относительно точки.
 *
 * Система координат: начало — центр рамки. Изображение рисуется по центру, масштабируется и затем сдвигается
 * на `offset` (экранные пиксели).
 */

/** Ширина и высота в CSS-пикселях. */
export interface Size {
  width: number
  height: number
}

/** Точка или сдвиг в CSS-пикселях. */
export interface Point {
  x: number
  y: number
}

/** Без сдвига. */
export const NO_OFFSET: Point = { x: 0, y: 0 }

/** Геометрия изображения в рамке. */
export class ImageGeometry {
  /** Исходный вид: изображение целиком помещается в рамку. */
  static readonly MIN_SCALE = 1
  /** Наибольшее увеличение относительно исходного вида. */
  static readonly MAX_SCALE = 5
  /** Шаг масштаба кнопок «Больше» и «Меньше». */
  static readonly SCALE_STEP = 0.5
  /** Увеличение двойным щелчком. */
  static readonly DOUBLE_CLICK_SCALE = 2.5

  /** Натуральный размер изображения (заглушка 4:3, пока оно не загрузилось). */
  private readonly natural: Size
  /** Размер рамки, в которой показано изображение. */
  private readonly frame: Size

  /**
   * @param natural Натуральный размер изображения или `null`, пока он неизвестен.
   * @param frame Размер рамки.
   */
  constructor(natural: Size | null, frame: Size) {
    this.natural = natural && natural.width > 0 && natural.height > 0 ? natural : { width: 4, height: 3 }
    this.frame = frame
  }

  /** Размер блока изображения при масштабе 1: целиком вписан в рамку. Масштаб — через `transform`. */
  layout(): Size {
    const fit = Math.min(this.frame.width / this.natural.width, this.frame.height / this.natural.height)
    return { width: this.natural.width * fit, height: this.natural.height * fit }
  }

  /** Масштаб в допустимых границах: от изображения целиком до `MAX_SCALE`. */
  static clampScale(scale: number): number {
    return Math.min(ImageGeometry.MAX_SCALE, Math.max(ImageGeometry.MIN_SCALE, scale))
  }

  /**
   * Сдвиг в границах: увеличенное изображение нельзя утащить за края рамки, но до любого его края можно
   * дотянуться; по оси, где оно меньше рамки, оно остаётся по центру.
   */
  clampOffset(offset: Point, scale: number): Point {
    const { width, height } = this.layout()
    // где сдвигать некуда — ровно 0 (не −0)
    const clamp = (value: number, max: number) => (max > 0 ? Math.max(-max, Math.min(max, value)) : 0)
    return { x: clamp(offset.x, (width * scale - this.frame.width) / 2), y: clamp(offset.y, (height * scale - this.frame.height) / 2) }
  }

  /**
   * Сдвиг после смены масштаба, при котором точка изображения под `focus` остаётся на месте (масштаб к указателю,
   * а не к центру рамки).
   * @param focus Точка относительно центра рамки.
   */
  static zoomOffset(offset: Point, fromScale: number, toScale: number, focus: Point): Point {
    const ratio = toScale / fromScale
    return { x: focus.x - (focus.x - offset.x) * ratio, y: focus.y - (focus.y - offset.y) * ratio }
  }
}
