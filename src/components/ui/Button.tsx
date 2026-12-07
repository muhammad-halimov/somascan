/**
 * Кнопки: с текстом и необязательной иконкой (текстовая, тональная, «Войти через Google»), круглая кнопка-значок
 * без подписи и кнопка замка, которая защищает поле или настройку от случайной правки.
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { LockIcon, LockOpenIcon } from '@/components/icons/Icons'
import './Button.css'

/**
 * Вид кнопки:
 * - `text` — текстовая кнопка без фона, для действий рядом с заголовком («Перечитать»);
 * - `tonal` — «таблетка» с мягкой акцентной заливкой на всю ширину, для действий формы;
 * - `google` — «Войти через Google» по правилам оформления Google.
 */
export type ButtonVariant = 'text' | 'tonal' | 'google'

/** Свойства `Button`. */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Вид кнопки. */
  variant?: ButtonVariant
  /** Необязательная иконка в начале. */
  icon?: ReactNode
  /** Действие выполняется: кнопка недоступна, иконка вращается. */
  busy?: boolean
}

/** Кнопка с текстом и необязательной иконкой. */
export function Button({ variant = 'text', icon, busy = false, disabled, className = '', children, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      className={`button is-${variant}${className ? ` ${className}` : ''}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {icon && <span className="button-icon-wrap" aria-hidden="true">{icon}</span>}
      <span>{children}</span>
    </button>
  )
}

/** Свойства `IconButton`. */
export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'title' | 'children'> {
  /** Иконка. */
  icon: ReactNode
  /** Название действия: всплывающая подсказка и доступное имя (подписи у кнопки нет). */
  label: string
  /** Цвет при наведении: `danger` — удаление, `accent` — остальное. */
  tone?: 'danger' | 'accent'
  /** Действие выполняется: кнопка недоступна, иконка вращается. */
  busy?: boolean
}

/** Круглая кнопка-значок без подписи: название — во всплывающей подсказке. */
export function IconButton({ icon, label, tone = 'accent', busy = false, disabled, className = '', ...rest }: IconButtonProps) {
  return (
    <button type="button" className={`icon-btn is-${tone}${className ? ` ${className}` : ''}`} aria-label={label} title={label} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {icon}
    </button>
  )
}

/** Кнопка замка: закрытый замок защищает поле или настройку от случайной правки, открытый — акцентный. */
export function LockButton({ locked, onToggle, label }: { locked: boolean; onToggle: () => void; label: string }) {
  return <IconButton className={`lock-btn${locked ? '' : ' is-open'}`} icon={locked ? <LockIcon /> : <LockOpenIcon />} label={label} aria-pressed={!locked} onClick={onToggle} />
}
