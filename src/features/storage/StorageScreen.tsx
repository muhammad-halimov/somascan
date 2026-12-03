/**
 * Вкладка «Хранилище» — как «Хранилище» мобильного приложения: куда сохранять (этот компьютер, сетевой диск,
 * Google Drive), у сетевого диска — учётная запись и расположение, у Google Drive — аккаунт, затем таблицы
 * с проверкой и лист Probe; когда таблицы не в Google Drive — «Устройства» (бирки с телефонов через копию Probe
 * в Google Drive), пояснение — в конце. У каждого места хранения свои файлы.
 *
 * Лаборатория и контроль качества (рабочее место на «Главной»): своё место хранения — этот компьютер или сетевой
 * диск (учётная запись и расположение — общие с цехом) и одна таблица (таблица коэффициентов, таблица качества);
 * Google Drive и «Устройств» нет.
 *
 * Над таблицами у всех рабочих мест и мест хранения — рапорты Betsy: директория рапортов («Запись» пишет
 * в последний рапорт в ней) или, с переключателем «Вручную» в заголовке, конкретный рапорт. У контроля качества —
 * только директория, куда ложится фиша из Betsy, и таблиц нет (`hasTables`).
 *
 * Сетевой диск: пока он не подключён (состояние проверяется при открытии и после правки сервера или папки),
 * таблицы и рапорты на нём недоступны — пути, выбор файла и проверка. Обязательные поля (сервер, учётная запись без
 * «Без авторизации», пути к таблицам) — со звёздочкой, пустые подсвечены.
 *
 * Секции — в своих файлах (`SmbSection`, `DriveSection`, `BetsySection`, `FilesSection`, `PhonesSection`),
 * проверки и подключение — `useStorageChecks`.
 */
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { DatabaseIcon, FolderIcon, GoogleDriveLogo, WindowsLogo } from '@/components/icons/Icons'
import { FormSection, Notice } from '@/components/ui/Layout'
import { Tabs } from '@/components/ui/Tabs'
import { appInfoStore, settingsStore, useSettings, useStore } from '@/app/state'
import { activeFiles, DESK_TARGETS, deskFile, deskOf, hasTables, isOneOf, TARGETS, workplaceTarget, type AppSettings, type Desk, type StorageTarget } from '@/shared/settings'
import { BetsySection } from './BetsySection'
import { DriveAccountSection } from './DriveSection'
import { FilesSection } from './FilesSection'
import { PhonesSection } from './PhonesSection'
import { SmbSection } from './SmbSection'
import { useFileChecks, useShare, type FileRow } from './useStorageChecks'
import './storage.css'

/** Значки мест хранения — как в мобильном приложении. */
const TARGET_ICONS: Record<StorageTarget, ReactNode> = { local: <FolderIcon />, smb: <WindowsLogo />, googleDrive: <GoogleDriveLogo /> }

/** Платформа окна Windows (`process.platform`): там другие примеры путей (`\\сервер\папка`, `C:\…`). */
const WINDOWS = 'win32'

/** Поля таблиц: у рабочего места с одной таблицей — она, у цеха — Consum (их может быть несколько), Sarjele и Probe. */
function fileRows(settings: AppSettings, desk: Desk | null, target: StorageTarget): FileRow[] {
  if (desk) return [{ id: `${desk}:${target}`, kind: desk, file: deskFile(settings, desk), index: 0 }]
  const files = activeFiles(settings)
  return [
    ...files.consums.map((file, index): FileRow => ({ id: `${target}:consum:${index}`, kind: 'consum', file, index })),
    { id: `${target}:sarjele`, kind: 'sarjele', file: files.sarjele, index: 0 },
    { id: `${target}:probe`, kind: 'probe', file: files.probe, index: 0 },
  ]
}

/**
 * Что ещё, кроме путей, меняет итог проверки таблиц цеха: лист Probe, листы проектов (Sarjele), у Google Drive —
 * вход и папка. У рабочего места с одной таблицей — ничего.
 */
function recheckKey(settings: AppSettings, desk: Desk | null, drive: boolean): string {
  if (desk) return ''
  const projects = settings.projects.map((p) => `${p.sheet}${p.create}${p.enabled}`).join('|')
  const account = drive ? `${settings.googleDrive.account}|${settings.googleDrive.folder}` : ''
  return `${settings.sheet}|${projects}|${account}`
}

/** Вкладка «Хранилище». */
export function StorageScreen() {
  const { t } = useTranslation('storage')
  const settings = useSettings()
  const { platform, documents } = useStore(appInfoStore)
  const windows = platform === WINDOWS
  const desk = deskOf(settings.workplace)
  // у лаборатории и контроля качества — своё место хранения
  const target = workplaceTarget(settings)
  const drive = target === 'googleDrive'
  // у контроля качества таблиц пока нет
  const tables = hasTables(settings.workplace)
  const rows = tables ? fileRows(settings, desk, target) : []
  const share = useShare(settings.smb, target === 'smb')
  // таблицы на сетевом диске — только когда он подключён
  const offline = target === 'smb' && !share.connected
  const { checks, run } = useFileChecks(rows, recheckKey(settings, desk, drive), !offline)
  const setTarget = (next: StorageTarget) => {
    if (!desk) settingsStore.update({ target: next })
    else if (isOneOf(DESK_TARGETS)(next)) settingsStore.update({ desks: { [desk]: { ...settings.desks[desk], target: next } } })
  }

  return (
    <>
      <FormSection title={t('target.title')} icon={<DatabaseIcon />}>
        <Tabs
          label={t('target.title')}
          value={target}
          options={(desk ? DESK_TARGETS : TARGETS).map((option: StorageTarget) => ({ value: option, label: t(`target.${option}`), icon: TARGET_ICONS[option] }))}
          onChange={setTarget}
        />
      </FormSection>

      {/* `key` по рабочему месту и месту хранения: при переключении формы появляются анимацией. */}
      <div key={`${settings.workplace}:${target}`} className="storage-stack anim-enter">
        {target === 'smb' && <SmbSection smb={settings.smb} windows={windows} share={share} tables={tables} />}
        {drive && <DriveAccountSection drive={settings.googleDrive} />}
        {offline && !(share.checking || share.mounting) && <Notice>{t('files.needsShare')}</Notice>}
        <BetsySection settings={settings} target={target} windows={windows} documents={documents} offline={offline} />
        {tables && (
          <FilesSection settings={settings} target={target} files={activeFiles(settings)} desk={desk} rows={rows} checks={checks} recheck={(r) => void run(r)} windows={windows} documents={documents} offline={offline} />
        )}
        {!drive && !desk && <PhonesSection settings={settings} />}
      </div>

      {/* Как и куда пишутся таблицы — пояснение в конце, как в мобильном приложении. */}
      {!desk && <Notice>{t('intro', { days: settings.backupDays })}</Notice>}
    </>
  )
}
