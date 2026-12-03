/**
 * Сетевой диск на вкладке «Хранилище»: учётная запись (нет при «Без авторизации»; имя и пароль обязательны),
 * расположение (сервер обязателен, общая папка — нет), «Проверить подключение» с состоянием под ней и переключатель
 * «Без авторизации» — подключение без имени и пароля, под текущей учётной записью системы.
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderIcon, PlugIcon, UserIcon } from '@/components/icons/Icons'
import { Button } from '@/components/ui/Button'
import { SecretInput, TextInput } from '@/components/ui/Inputs'
import { Field, FieldRow, FormSection, StatusBadge } from '@/components/ui/Layout'
import { List, ListItem, Switch } from '@/components/ui/List'
import { useMessages } from '@/app/i18n'
import { api, settingsStore } from '@/app/state'
import { message } from '@/shared/messages'
import { PASSWORD_MASK, type SmbSettings } from '@/shared/settings'
import { sharePath } from './paths'
import type { ShareState } from './useStorageChecks'

/** Свойства `SmbSection`. */
interface SmbSectionProps {
  smb: SmbSettings
  /** Окно в Windows (общая папка — `\\сервер\папка`, а не `/Volumes/папка`). */
  windows: boolean
  share: ShareState
  /** У рабочего места есть таблицы (иначе подсказка — про директорию рапортов). */
  tables: boolean
}

/** Сетевой диск: учётная запись, расположение, подключение и «Без авторизации». */
export function SmbSection({ smb, windows, share, tables }: SmbSectionProps) {
  const { t } = useTranslation('storage')
  // пароль хранится только в главном процессе (зашифрованным); окно видит маску, пока пароль не нужен
  const [password, setPassword] = useState(smb.password)
  const set = (patch: Partial<SmbSettings>) => settingsStore.update({ smb: patch })
  const reveal = async () => {
    if (password === PASSWORD_MASK) setPassword(await api.smbPassword())
  }
  const account = !smb.anonymous
  const invalid = (value: string) => (value ? undefined : 'is-invalid')
  // подключаться не с чем — сказать сразу, не дёргая систему
  const missing = !smb.host ? message('smb.noHost') : account && (!smb.username || !password) ? message('smb.noAccount') : undefined

  return (
    <>
      {account && (
        <FormSection title={t('smb.account')} icon={<UserIcon />}>
          <FieldRow>
            <Field label={t('smb.domain')}>
              <TextInput placeholder={t('smb.domainPlaceholder')} value={smb.domain} onChange={(domain) => set({ domain })} />
            </Field>
            <Field label={t('smb.username')} required>
              <TextInput autoComplete="username" aria-required="true" className={invalid(smb.username)} value={smb.username} onChange={(username) => set({ username })} />
            </Field>
          </FieldRow>
          <Field label={t('smb.password')} required>
            <SecretInput
              autoComplete="current-password"
              aria-required="true"
              className={invalid(password)}
              value={password}
              onReveal={reveal}
              onChange={(p) => {
                setPassword(p)
                void api.setSettings({ smb: { password: p } })
              }}
              showLabel={t('smb.showPassword')}
              hideLabel={t('smb.hidePassword')}
            />
          </Field>
        </FormSection>
      )}

      <FormSection title={t('smb.location')} icon={<FolderIcon />} hint={tables ? t('smb.hint') : t('smb.hintReports')}>
        <Field label={t('smb.host')} required>
          <TextInput placeholder={t('smb.hostPlaceholder')} aria-required="true" className={invalid(smb.host)} value={smb.host} onChange={(host) => set({ host: host.trim() })} />
        </Field>
        <Field label={t('smb.share')}>
          <TextInput placeholder={t('smb.sharePlaceholder')} value={smb.share} onChange={(value) => set({ share: value.trim() })} />
        </Field>
      </FormSection>

      <Button variant="tonal" icon={<PlugIcon />} busy={share.mounting} onClick={() => void share.mount(missing)}>
        {share.mounting ? t('smb.mounting') : t('smb.mount')}
      </Button>
      <div className="storage-check" role="status">
        <ShareStatus share={share} fallback={sharePath(smb, windows)} />
      </div>

      <List label={t('smb.anonymous')}>
        <ListItem
          itemRole="checkbox"
          leading={<UserIcon />}
          primary={t('smb.anonymous')}
          secondary={t('smb.anonymousHint')}
          selected={smb.anonymous}
          trailing={<Switch on={smb.anonymous} />}
          onClick={() => set({ anonymous: !smb.anonymous })}
        />
      </List>
    </>
  )
}

/** Состояние сетевого диска: проверяется, подключается, подключено (куда), не подключено или почему нет. */
function ShareStatus({ share, fallback }: { share: ShareState; fallback: string }) {
  const { t } = useTranslation('storage')
  const format = useMessages()
  const { mounting, checking, result } = share
  if (mounting) return <StatusBadge tone="info">{t('smb.mounting')}</StatusBadge>
  if (checking) return <StatusBadge tone="info">{t('smb.checking')}</StatusBadge>
  if (result?.ok) return <StatusBadge tone="success">{t('smb.connected', { mount: result.mount || fallback })}</StatusBadge>
  if (result?.error) return <StatusBadge tone="danger">{format(result.error)}</StatusBadge>
  if (result) return <StatusBadge tone="neutral">{t('smb.notConnected')}</StatusBadge>
  return null
}
