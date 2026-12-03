/**
 * Части полей пути на вкладке «Хранилище»: кнопка замка, кнопка проверки и итог проверки под полем — общие
 * у таблиц, рапортов Betsy, папки Google Drive и копии Probe для телефонов.
 */
import type { ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { LockIcon, LockOpenIcon } from '@/components/icons/Icons'
import type { InputAction } from '@/components/ui/Inputs'
import { StatusBadge } from '@/components/ui/Layout'
import { useMessages } from '@/app/i18n'
import { settingsStore } from '@/app/state'
import type { AppSettings } from '@/shared/settings'
import type { FileCheck } from './useStorageChecks'

/** Поле под замком: путь к таблице, папка Google Drive, копия Probe для телефонов или рапорты Betsy. */
type LockKey = keyof AppSettings['locked']

/**
 * Кнопка замка поля пути: закрыт — правка недоступна; состояние хранится в настройках.
 * @param ns Раздел подписей замка («Открыть / Закрыть путь к таблице», у рапортов — к рапортам).
 */
export function lockAction(settings: AppSettings, key: LockKey, t: TFunction<'storage'>, ns: 'files' | 'betsy' = 'files'): InputAction {
  const locked = settings.locked[key]
  return {
    icon: locked ? <LockIcon /> : <LockOpenIcon />,
    label: locked ? t(`${ns}.unlock`) : t(`${ns}.lock`),
    tone: locked ? undefined : 'accent',
    onClick: () => settingsStore.update({ locked: { [key]: !locked } }),
  }
}

/** Кнопка проверки в поле пути: цвет — итог последней проверки. */
export function checkAction(check: FileCheck, icon: ReactNode, label: string, disabled: boolean, onClick: () => void): InputAction {
  return { icon, label, busy: check === 'busy', tone: check && check !== 'busy' ? (check.ok ? 'success' : 'danger') : undefined, disabled, onClick }
}

/** Итог проверки под полем: идёт, найдено или почему нет. */
export function CheckStatus({ check, busyLabel }: { check: FileCheck; busyLabel: string }) {
  const format = useMessages()
  if (check === 'busy') return <StatusBadge tone="info">{busyLabel}</StatusBadge>
  return check ? <StatusBadge tone={check.ok ? 'success' : 'danger'}>{format(check.msg)}</StatusBadge> : null
}
