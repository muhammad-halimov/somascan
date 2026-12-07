/**
 * Масштаб и сдвиг изображения в просмотре (`ImageViewer`) — как `usePhotoTransform` мобильного приложения (ветка
 * main), без поворота и жестов пальцами, с колесом мыши и щипком тачпада компьютера.
 *
 * Масштаб считается от исходного вида (изображение целиком): «увеличено» — крупнее исходного, тогда мышь двигает
 * изображение; увеличение — до `ImageGeometry.MAX_SCALE` раз. Кнопки «Больше», «Меньше», «Сброс» и двойной щелчок
 * меняют вид плавно (`animated`), колесо и перетаскивание — сразу. Колесо (и щипок тачпада) масштабирует к указателю,
 * двойной щелчок увеличивает к точке щелчка, у увеличенного — возвращает исходный вид. Сдвиг всегда ограничен так,
 * чтобы изображение не уезжало за края рамки, но до любого его края можно дотянуться.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react'
import { ImageGeometry, NO_OFFSET, type Point, type Size } from './ImageGeometry'

/** Масштаб и сдвиг: меняются вместе (функциональным обновлением — частые события колеса не теряются). */
interface View {
  scale: number
  offset: Point
}

/** Начало перетаскивания: указатель, его позиция и сдвиг в этот момент. */
interface PanStart {
  pointerId: number
  position: Point
  offset: Point
}

/** Исходный вид. */
const PRISTINE: View = { scale: ImageGeometry.MIN_SCALE, offset: NO_OFFSET }
/** Размер рамки до первого замера. */
const INITIAL_FRAME: Size = { width: 520, height: 400 }
/** Увеличение больше исходного на эту долю — уже «увеличено» (дробные погрешности колеса не в счёт). */
const ZOOM_EPSILON = 0.01
/**
 * Колесо: масштаб меняется в `exp(-deltaY × k)` раз. Щипок тачпада приходит колесом с `ctrlKey` и мелкими шагами —
 * у него коэффициент больше.
 */
const WHEEL_ZOOM = 0.002
const PINCH_ZOOM = 0.01

/** Масштаб и сдвиг изображения в рамке. */
export function useImageTransform(naturalSize: Size | null) {
  const [view, setView] = useState<View>(PRISTINE)
  const [frameSize, setFrameSize] = useState<Size>(INITIAL_FRAME)
  /** Последнее изменение — кнопкой или двойным щелчком: показывается плавно. */
  const [animated, setAnimated] = useState(false)
  const frameElement = useRef<HTMLElement | null>(null)
  const panStart = useRef<PanStart | null>(null)

  const geometry = new ImageGeometry(naturalSize, frameSize)
  // колесо и перетаскивание берут геометрию последней отрисовки (рамка и размер изображения)
  const geometryRef = useRef(geometry)
  useEffect(() => {
    geometryRef.current = geometry
  })
  const { scale, offset } = view
  const isZoomed = scale > ImageGeometry.MIN_SCALE + ZOOM_EPSILON

  /** Точка экрана относительно центра рамки. */
  const fromFrameCenter = useCallback((point: Point): Point => {
    const rect = frameElement.current?.getBoundingClientRect()
    if (!rect) return NO_OFFSET
    return { x: point.x - (rect.left + rect.width / 2), y: point.y - (rect.top + rect.height / 2) }
  }, [])

  /** Новый масштаб (в границах) и сдвиг, при котором точка `focus` (от центра рамки) остаётся на месте. */
  const scaleAround = useCallback((next: (scale: number) => number, focus: Point) =>
    setView((current) => {
      const target = ImageGeometry.clampScale(next(current.scale))
      return { scale: target, offset: geometryRef.current.clampOffset(ImageGeometry.zoomOffset(current.offset, current.scale, target, focus), target) }
    }), [])

  /**
   * Callback-ref для рамки: измеряет её сейчас и при каждом изменении размера и слушает колесо — масштаб
   * к указателю, сразу. Колесо слушается не пассивно: оно не прокручивает окно под просмотром. React 19 вызывает
   * возвращённую очистку при размонтировании.
   */
  const attachFrame = useCallback((element: HTMLElement | null) => {
    frameElement.current = element
    if (!element) return
    const measure = () => setFrameSize({ width: element.clientWidth, height: element.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? PINCH_ZOOM : WHEEL_ZOOM))
      setAnimated(false)
      scaleAround((current) => current * factor, fromFrameCenter({ x: event.clientX, y: event.clientY }))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      element.removeEventListener('wheel', wheel)
      if (frameElement.current === element) frameElement.current = null
    }
  }, [fromFrameCenter, scaleAround])

  /** Кнопки масштаба: к центру рамки, плавно. */
  const zoomBy = (step: number) => {
    setAnimated(true)
    scaleAround((current) => current + step, NO_OFFSET)
  }

  /** Двойной щелчок: плавное увеличение к точке щелчка; у увеличенного — исходный вид. */
  const toggleZoomAt = (point: Point) => {
    setAnimated(true)
    if (isZoomed) setView(PRISTINE)
    else scaleAround(() => ImageGeometry.DOUBLE_CLICK_SCALE, fromFrameCenter(point))
  }

  /** Перетаскивание увеличенного изображения (левой кнопкой). */
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !isZoomed) return
    setAnimated(false)
    event.currentTarget.setPointerCapture(event.pointerId)
    panStart.current = { pointerId: event.pointerId, position: { x: event.clientX, y: event.clientY }, offset }
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const pan = panStart.current
    if (!pan || pan.pointerId !== event.pointerId) return
    const next = { x: pan.offset.x + event.clientX - pan.position.x, y: pan.offset.y + event.clientY - pan.position.y }
    setView((current) => ({ ...current, offset: geometryRef.current.clampOffset(next, current.scale) }))
  }
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (panStart.current?.pointerId === event.pointerId) panStart.current = null
  }

  return {
    /** Callback-ref для рамки. */
    attachFrame,
    scale,
    offset,
    /** Размер блока изображения при масштабе 1 (вписан в рамку). */
    layout: geometry.layout(),
    isZoomed,
    /** Последнее изменение показывать плавно (кнопки, двойной щелчок), а не сразу (колесо, перетаскивание). */
    animated,
    /** Исходный вид: сбрасывать нечего. */
    isPristine: !isZoomed && offset.x === 0 && offset.y === 0,
    canZoomIn: scale < ImageGeometry.MAX_SCALE - ZOOM_EPSILON,
    canZoomOut: isZoomed,
    zoomIn: () => zoomBy(ImageGeometry.SCALE_STEP),
    zoomOut: () => zoomBy(-ImageGeometry.SCALE_STEP),
    /** «Сброс»: исходный вид, плавно. */
    reset: () => {
      setAnimated(true)
      setView(PRISTINE)
    },
    toggleZoomAt,
    /** Обработчики перетаскивания. */
    pointerHandlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp },
  }
}
