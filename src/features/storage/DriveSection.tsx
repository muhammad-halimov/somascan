/**
 * Google Drive на вкладке «Хранилище»: аккаунт («Войти через Google» — вход в браузере системы, после входа — почта
 * аккаунта и «Выйти» справа в заголовке) и папка таблиц под замком. Аккаунт и папка — общие у места хранения
 * Google Drive и «Устройств» (копия Probe для телефонов).
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { GoogleLogo, LogoutIcon } from '@/components/icons/Icons'
import { Button } from '@/components/ui/Button'
import { ActionTextInput } from '@/components/ui/Inputs'
import { Field, FormSection, StatusBadge } from '@/components/ui/Layout'
import { useMessages } from '@/app/i18n'
import { api, settingsStore } from '@/app/state'
import type { AppSettings, GoogleDriveSettings } from '@/shared/settings'
import { lockAction } from './fieldParts'

/** Аккаунт Google — секция места хранения Google Drive. */
export function DriveAccountSection({ drive }: { drive: GoogleDriveSettings }) {
  const { t } = useTranslation('storage')
  return (
    <FormSection title={t('googleDrive.account')} icon={<GoogleLogo />} action={drive.account ? <DriveSignOutButton drive={drive} /> : undefined}>
      <DriveAccount drive={drive} />
    </FormSection>
  )
}

/** «Выйти» из Google (справа в заголовке секции): с подтверждением, доступ отзывается. */
export function DriveSignOutButton({ drive }: { drive: GoogleDriveSettings }) {
  const { t } = useTranslation('storage')
  const signOut = async () => {
    const ok = await api.confirm({ title: t('googleDrive.signOutTitle'), message: t('googleDrive.signOutMessage', { account: drive.account }), ok: t('googleDrive.signOut') })
    if (ok) await api.driveSignOut()
  }
  return (
    <Button variant="text" icon={<LogoutIcon />} aria-label={t('googleDrive.signOutLabel')} onClick={() => void signOut()}>
      {t('googleDrive.signOut')}
    </Button>
  )
}

/** Вошедший аккаунт или «Войти через Google» (ошибка входа — под кнопкой). */
export function DriveAccount({ drive }: { drive: GoogleDriveSettings }) {
  const { t } = useTranslation('storage')
  const format = useMessages()
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const signIn = async () => {
    setSigningIn(true)
    setError(null)
    const r = await api.driveSignIn()
    setSigningIn(false)
    if (!r.ok && r.error) setError(format(r.error))
  }
  return drive.account ? (
    <div className="storage-account">
      <StatusBadge tone="success">{t('googleDrive.signedIn', { account: drive.account })}</StatusBadge>
    </div>
  ) : (
    <>
      <Button variant="google" icon={<GoogleLogo />} busy={signingIn} onClick={() => void signIn()}>
        {signingIn ? t('googleDrive.signingIn') : t('googleDrive.signIn')}
      </Button>
      {error && (
        <div className="storage-check" role="status">
          <StatusBadge tone="danger">{error}</StatusBadge>
        </div>
      )}
    </>
  )
}

/** Папка Google Drive (ссылка или id; пусто — «Мой диск») под замком. */
export function DriveFolderField({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('storage')
  return (
    <Field label={t('googleDrive.folder')}>
      <ActionTextInput
        placeholder={t('googleDrive.folderPlaceholder')}
        value={settings.googleDrive.folder}
        onChange={(folder) => settingsStore.update({ googleDrive: { folder: folder.trim() } })}
        locked={settings.locked.folder}
        action={[lockAction(settings, 'folder', t)]}
      />
    </Field>
  )
}
