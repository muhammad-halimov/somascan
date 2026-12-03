/**
 * Плоский список: строки без карточек, разделённые тонкими линиями; строка может быть кнопкой
 * или переключателем (`Switch` справа), в том числе переключателем под замком (`LockedSwitchItem`).
 */
import type { ReactNode } from 'react'
import { LockButton } from './Button'
import './List.css'

/** Свойства `List`. */
export interface ListProps {
  /** Пункты списка (`ListItem`). */
  children: ReactNode
  /** Доступное имя списка. */
  label?: string
  /** Дополнительный CSS-класс (например, для ограничения высоты). */
  className?: string
}

/** Плоский список в стиле Material: строки без карточек, разделённые тонкими линиями. */
export function List({ children, label, className = '' }: ListProps) {
  return (
    <ul className={`list${className ? ` ${className}` : ''}`} aria-label={label}>
      {children}
    </ul>
  )
}

/** Свойства `ListItem`. */
export interface ListItemProps {
  /** Основной текст. */
  primary: ReactNode
  /** Второстепенный текст под основным. */
  secondary?: ReactNode
  /** Элемент слева (иконка статуса). */
  leading?: ReactNode
  /** Элемент справа (галочка, кнопка). */
  trailing?: ReactNode
  /** Своя кнопка справа, вне строки-кнопки (замок): вложить кнопку в кнопку нельзя. */
  aside?: ReactNode
  /** Выбранный пункт: акцентный цвет. */
  selected?: boolean
  /** Пункт нельзя нажать. */
  disabled?: boolean
  /** Если задан, строка — кнопка. */
  onClick?: () => void
  /** Роль строки-кнопки (`radio` — выбор одного, `checkbox` — выбор нескольких); тогда `selected` отражается в `aria-checked`. */
  itemRole?: 'radio' | 'checkbox' | 'button'
  /** Дополнительный CSS-класс строки (анимации появления и удаления). */
  className?: string
  /** Строка раскрывает шторку: состояние для `aria-expanded`. */
  expanded?: boolean
}

/**
 * Строка списка. С `onClick` вся строка — кнопка; без него — просто строка
 * (в `trailing` можно положить свою кнопку, например «удалить»).
 */
export function ListItem({ primary, secondary, leading, trailing, aside, selected = false, disabled = false, onClick, itemRole, className = '', expanded }: ListItemProps) {
  // у переключателей состояние показывает сам переключатель — строку не выделяем
  const classes = `list-item${selected && itemRole !== 'checkbox' ? ' is-selected' : ''}${className ? ` ${className}` : ''}`
  const content = (
    <>
      {leading && <span className="list-item-leading">{leading}</span>}
      <span className="list-item-text">
        <span className="list-item-primary">{primary}</span>
        {secondary && <span className="list-item-secondary">{secondary}</span>}
      </span>
      {trailing && <span className="list-item-trailing">{trailing}</span>}
    </>
  )

  if (!onClick) return <li className={classes}>{content}</li>
  return (
    <li role="none" className={aside ? 'list-row' : undefined}>
      <button
        type="button"
        role={itemRole}
        aria-checked={itemRole === 'radio' || itemRole === 'checkbox' ? selected : undefined}
        aria-expanded={expanded}
        className={`${classes} is-interactive`}
        disabled={disabled}
        onClick={onClick}
      >
        {content}
      </button>
      {aside}
    </li>
  )
}

/** Переключатель в строке списка (только вид: нажатие обрабатывает строка). */
export function Switch({ on }: { on: boolean }) {
  return (
    <span className={`switch${on ? ' is-on' : ''}`} aria-hidden="true">
      <i />
    </span>
  )
}

/** Свойства `LockedSwitchItem`. */
export interface LockedSwitchItemProps {
  /** Основной текст. */
  primary: ReactNode
  /** Второстепенный текст под основным. */
  secondary?: ReactNode
  /** Иконка слева. */
  leading?: ReactNode
  /** Включено ли. */
  on: boolean
  /** Переключает (строкой или самим переключателем). */
  onToggle: () => void
  /** Замок закрыт: переключить нельзя. Состояние замка — у вызывающего: замок может закрывать и другие поля. */
  locked: boolean
  /** Открывает или закрывает замок. */
  onLockToggle: () => void
  /** Подпись замка, когда он закрыт («Открыть …»). */
  unlockLabel: string
  /** Подпись замка, когда он открыт («Закрыть …»). */
  lockLabel: string
}

/**
 * Строка-переключатель под замком: пока замок закрыт, строка и переключатель недоступны. Справа — замок, за ним
 * переключатель отдельной кнопкой (строку тоже можно нажать): вложить кнопку в кнопку нельзя.
 */
export function LockedSwitchItem({ primary, secondary, leading, on, onToggle, locked, onLockToggle, unlockLabel, lockLabel }: LockedSwitchItemProps) {
  return (
    <ListItem
      itemRole="checkbox"
      leading={leading}
      primary={primary}
      secondary={secondary}
      selected={on}
      disabled={locked}
      aside={
        <>
          <LockButton locked={locked} label={locked ? unlockLabel : lockLabel} onToggle={onLockToggle} />
          {/* переключатель справа от замка — отдельной кнопкой (строку тоже можно нажать) */}
          <button type="button" className="switch-btn" tabIndex={-1} aria-hidden="true" disabled={locked} onClick={onToggle}>
            <Switch on={on} />
          </button>
        </>
      }
      onClick={onToggle}
    />
  )
}
