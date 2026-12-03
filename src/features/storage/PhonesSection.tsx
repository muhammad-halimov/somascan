/**
 * «Устройства» на вкладке «Хранилище» — телефоны без доступа к сети компании: мобильное приложение пишет бирки
 * в копию Probe в Google Drive, программа переносит их в Probe и выкладывает Probe на место копии
 * (`host/PhoneBridge`). Аккаунт и папка — общие с местом хранения Google Drive, имя копии — его имя Probe.
 * «Звонок» через Firebase Firestore (`FirestoreBell`) ускоряет перенос.
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BellIcon, GoogleDriveLogo, PhoneIcon } from '@/components/icons/Icons'
import { ActionTextInput, TextInput } from '@/components/ui/Inputs'
import { Field, FieldRow, FormSection, StatusBadge } from '@/components/ui/Layout'
import { List, LockedSwitchItem } from '@/components/ui/List'
import { useLocale, useMessages } from '@/app/i18n'
import { runStore, settingsStore, useStore } from '@/app/state'
import type { BridgeState } from '@/shared/protocol'
import { DEFAULT_FILE_NAMES, type AppSettings } from '@/shared/settings'
import { DriveAccount, DriveFolderField, DriveSignOutButton } from './DriveSection'
import { lockAction } from './fieldParts'

/** Пример ID проекта Firebase в подсказке поля. */
const FIREBASE_PROJECT_EXAMPLE = 'somascan-12345'
/** Начало ключа Web API Firebase в подсказке поля. */
const FIREBASE_KEY_EXAMPLE = 'AIza…'

/**
 * Телефоны: переключатель моста под замком (закрывается снова при уходе с вкладки), аккаунт Google, папка и имя
 * копии Probe, состояние моста и «звонок» Firestore.
 */
export function PhonesSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('storage')
  const run = useStore(runStore)
  const drive = settings.googleDrive
  const [locked, setLocked] = useState(true)
  return (
    <FormSection
      title={t('phones.title')}
      icon={<PhoneIcon />}
      action={settings.bridge && drive.account ? <DriveSignOutButton drive={drive} /> : undefined}
      hint={settings.bridge ? t('phones.hint') : undefined}
    >
      <List label={t('phones.title')}>
        <LockedSwitchItem
          leading={<GoogleDriveLogo />}
          primary={t('phones.enable')}
          secondary={t('phones.enableHint')}
          on={settings.bridge}
          onToggle={() => settingsStore.update({ bridge: !settings.bridge })}
          locked={locked}
          onLockToggle={() => setLocked(!locked)}
          unlockLabel={t('phones.enableUnlock')}
          lockLabel={t('phones.enableLock')}
        />
      </List>
      {settings.bridge && (
        <>
          <DriveAccount drive={drive} />
          <DriveFolderField settings={settings} />
          <Field label={t('phones.copy')}>
            <ActionTextInput
              placeholder={DEFAULT_FILE_NAMES.probe}
              value={settings.files.googleDrive.probe}
              onChange={(probe) => settingsStore.update({ files: { googleDrive: { ...settings.files.googleDrive, probe: probe.trim() } } })}
              locked={settings.locked.copy}
              action={[lockAction(settings, 'copy', t)]}
            />
          </Field>
          <div className="storage-check" role="status">
            <BridgeStatus bridge={run.bridge} />
          </div>
          <FirestoreBell settings={settings} bridge={run.bridge} />
        </>
      )}
    </FormSection>
  )
}

/** Состояние моста строкой: что мешает, ждут ли бирки, когда копия сверена. */
function BridgeStatus({ bridge }: { bridge: BridgeState }) {
  const { t } = useTranslation('storage')
  const format = useMessages()
  const { time } = useLocale()
  if (bridge.problem) return <StatusBadge tone="danger">{format(bridge.problem)}</StatusBadge>
  if (bridge.waiting) return <StatusBadge tone="attention">{t('phones.waiting')}</StatusBadge>
  if (bridge.syncedAt) return <StatusBadge tone="success">{t('phones.synced', { time: time(bridge.syncedAt) })}</StatusBadge>
  return null
}

/**
 * «Звонок» телефонов через Firebase Firestore: телефон после записи сообщает программе, и перенос идёт сразу,
 * а не при проверке копии. Переключатель, ID проекта и ключ Web API — за одним замком (закрывается снова при уходе
 * с вкладки); слушает окно (`app/bellListener`), пока работает мост.
 */
function FirestoreBell({ settings, bridge }: { settings: AppSettings; bridge: BridgeState }) {
  const { t } = useTranslation('storage')
  const [locked, setLocked] = useState(true)
  const { firestore } = settings
  const lockedClass = locked ? 'is-locked' : undefined
  return (
    <>
      <List label={t('phones.firestore')}>
        <LockedSwitchItem
          leading={<BellIcon />}
          primary={t('phones.firestore')}
          secondary={t('phones.firestoreHint')}
          on={firestore.enabled}
          onToggle={() => settingsStore.update({ firestore: { enabled: !firestore.enabled } })}
          locked={locked}
          onLockToggle={() => setLocked(!locked)}
          unlockLabel={t('phones.firestoreUnlock')}
          lockLabel={t('phones.firestoreLock')}
        />
      </List>
      {firestore.enabled && (
        <>
          <FieldRow>
            <Field label={t('phones.projectId')}>
              <TextInput placeholder={FIREBASE_PROJECT_EXAMPLE} value={firestore.projectId} readOnly={locked} className={lockedClass} onChange={(projectId) => settingsStore.update({ firestore: { projectId: projectId.trim() } })} />
            </Field>
            <Field label={t('phones.apiKey')}>
              <TextInput placeholder={FIREBASE_KEY_EXAMPLE} value={firestore.apiKey} readOnly={locked} className={lockedClass} onChange={(apiKey) => settingsStore.update({ firestore: { apiKey: apiKey.trim() } })} />
            </Field>
          </FieldRow>
          {bridge.bell && (
            <div className="storage-check" role="status">
              {bridge.bellError ? <StatusBadge tone="danger">{t('phones.bellFailed', { error: bridge.bellError })}</StatusBadge> : <StatusBadge tone="success">{t('phones.bellOn')}</StatusBadge>}
            </div>
          )}
        </>
      )}
    </>
  )
}
