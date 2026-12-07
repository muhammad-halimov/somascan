/**
 * Просмотр изображения на всё окно — как просмотр фото мобильного приложения (ветка main, `PhotoViewer`): тёмный
 * фон, заголовок с крестиком сверху, круглые кнопки «Меньше», «Больше», «Сброс» с подписями снизу, изображение
 * между ними (`useImageTransform`: колесо и щипок тачпада, двойной щелчок, перетаскивание увеличенного).
 * Закрывается крестиком и клавишей Escape: сначала анимация закрытия, затем `onClosed`. Фокус при открытии —
 * на крестике, после закрытия возвращается туда, откуда просмотр открыли.
 * Рисуется в `document.body`: колесо над просмотром не прокручивает вкладку под ним.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { AddIcon, CloseIcon, ResetIcon, ZoomOutIcon } from '@/components/icons/Icons'
import type { Size } from './ImageGeometry'
import { useImageTransform } from './useImageTransform'
import './ImageViewer.css'

/** Длительность анимации закрытия, мс (CSS берёт её из `--viewer-exit`). */
const EXIT_MS = 200

/** Свойства `ImageViewer`. */
export interface ImageViewerProps {
  /** Адрес изображения. */
  src: string
  /** Заголовок просмотра; он же — доступное имя изображения. */
  title: string
  /** Натуральный размер, если известен заранее (после загрузки берётся размер самого изображения). */
  naturalSize?: Size | null
  /** Прозрачный фон — на белом листе в клетку (`--paper-sheet`): тёмная подпись не сливается с тёмным фоном. */
  paper?: boolean
  /** Просмотр закрыт (анимация закрытия кончилась). */
  onClosed: () => void
}

/** Просмотр изображения на всё окно. */
export function ImageViewer({ src, title, naturalSize = null, paper = false, onClosed }: ImageViewerProps) {
  const { t } = useTranslation()
  const [loadedSize, setLoadedSize] = useState<Size | null>(null)
  const [closing, setClosing] = useState(false)
  const transform = useImageTransform(loadedSize ?? naturalSize)
  const { attachFrame, offset, scale, layout, animated, isZoomed } = transform
  const closeButton = useRef<HTMLButtonElement>(null)
  const closed = useRef(onClosed)
  useEffect(() => {
    closed.current = onClosed
  })

  // закрытие: анимация, затем `onClosed`
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(() => closed.current(), EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [closing])

  // Escape закрывает; фокус — на крестик, после закрытия — обратно
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeButton.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setClosing(true)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      opener?.focus()
    }
  }, [])

  return createPortal(
    <section className={`image-viewer${closing ? ' is-closing' : ''}`} role="dialog" aria-modal="true" aria-label={title} style={{ '--viewer-exit': `${EXIT_MS}ms` } as CSSProperties}>
      <header className="image-viewer-header">
        <h2>{title}</h2>
        <ViewerButton ref={closeButton} icon={<CloseIcon />} caption={t('viewer.close')} label={t('viewer.closeLabel')} onClick={() => setClosing(true)} />
      </header>
      <div
        ref={attachFrame}
        className={`image-viewer-stage${isZoomed ? ' is-zoomed' : ''}`}
        onDoubleClick={(event) => transform.toggleZoomAt({ x: event.clientX, y: event.clientY })}
        {...transform.pointerHandlers}
      >
        {/* внешний слой сдвигает, внутренний масштабирует вокруг центра; до загрузки скрыто — пропорции неизвестны */}
        <span className={`image-pan-layer${loadedSize ? ' is-loaded' : ''}${animated ? ' is-animated' : ''}`} style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}>
          <span className={`image-transform${paper ? ' is-paper' : ''}`} style={{ width: layout.width, height: layout.height, transform: `translate(-50%, -50%) scale(${scale})` }}>
            <img
              src={src}
              alt={title}
              draggable={false}
              decoding="async"
              onLoad={(event) => {
                const image = event.currentTarget
                void image.decode().catch(() => undefined).then(() => image.isConnected && setLoadedSize({ width: image.naturalWidth, height: image.naturalHeight }))
              }}
            />
          </span>
        </span>
      </div>
      <div className="image-viewer-controls" role="group" aria-label={t('viewer.controls')}>
        <ViewerButton icon={<ZoomOutIcon />} caption={t('viewer.zoomOut')} label={t('viewer.zoomOutLabel')} disabled={!transform.canZoomOut} onClick={transform.zoomOut} />
        <ViewerButton icon={<AddIcon />} caption={t('viewer.zoomIn')} label={t('viewer.zoomInLabel')} disabled={!transform.canZoomIn} onClick={transform.zoomIn} />
        <ViewerButton icon={<ResetIcon />} caption={t('viewer.reset')} label={t('viewer.resetLabel')} disabled={transform.isPristine} onClick={transform.reset} />
      </div>
    </section>,
    document.body,
  )
}

/** Круглая кнопка на тёмном фоне с короткой подписью снизу (как `ActionButton` вида overlay мобильного приложения). */
function ViewerButton({ ref, icon, caption, label, disabled, onClick }: { ref?: Ref<HTMLButtonElement>; icon: ReactNode; caption: string; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button ref={ref} type="button" className="viewer-button" aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <span className="viewer-button-icon">{icon}</span>
      <span className="viewer-button-caption" aria-hidden="true">{caption}</span>
    </button>
  )
}
