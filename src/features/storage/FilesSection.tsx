/**
 * Таблицы на вкладке «Хранилище» (обязательны): у Google Drive — папка и имена файлов в ней, у остальных — пути
 * к Consum, Sarjele и Probe; у каждой — замок от случайной правки, выбор файла и проверка, итог — строкой под полем;
 * в конце — лист Probe. У контроля качества — одна таблица: коэффициентов лаборатории, без листа Probe. Сетевой диск не подключён —
 * всё недоступно.
 */
import { useTranslation } from 'react-i18next'
import { FolderIcon, TableIcon, TrashIcon } from '@/components/icons/Icons'
import { ActionTextInput, SelectInput } from '@/components/ui/Inputs'
import { Field, FormSection } from '@/components/ui/Layout'
import { api, appInfoStore, settingsStore, useStore } from '@/app/state'
import { DEFAULT_FILE_NAMES, deskOfTable, isDeskTable, type AppSettings, type Desk, type FileKind, type FileSet, type StorageTarget } from '@/shared/settings'
import { DriveFolderField } from './DriveSection'
import { CheckStatus, checkAction, lockAction } from './fieldParts'
import { cleanPath, examplePath } from './paths'
import type { FileCheck, FileRow } from './useStorageChecks'

/** Свойства `FilesSection`. */
interface FilesSectionProps {
  settings: AppSettings
  /** Место хранения на экране: у контроля качества — своё. */
  target: StorageTarget
  /** Таблицы цеха в этом месте хранения. */
  files: FileSet
  /** Рабочее место с одной таблицей или `null` (цех). */
  desk: Desk | null
  rows: FileRow[]
  checks: Record<string, FileCheck>
  recheck: (row: FileRow) => void
  /** Окно в Windows (другие примеры путей). */
  windows: boolean
  /** Папка «Документы» этого компьютера — пример локального пути. */
  documents: string
  /** Сетевой диск не подключён: таблицы на нём недоступны. */
  offline: boolean
}

/** Таблицы: поля путей (имён в Google Drive) с замком, выбором и проверкой, и лист Probe. */
export function FilesSection({ settings, target, files, desk, rows, checks, recheck, windows, documents, offline }: FilesSectionProps) {
  const { t } = useTranslation('storage')
  const { year } = useStore(appInfoStore)
  const drive = target === 'googleDrive'
  /** Меняет набор файлов текущего места хранения (другие места не трогаются). */
  const setFiles = (patch: Partial<FileSet>) => settingsStore.update({ files: { [target]: { ...files, ...patch } } })
  const setConsums = (consums: string[]) => setFiles({ consums })
  const setPath = (r: FileRow, file: string) => {
    if (isDeskTable(r.kind)) {
      const owner = deskOfTable(r.kind)
      const own = settings.desks[owner]
      settingsStore.update({ desks: { [owner]: { ...own, files: { ...own.files, [own.target]: file } } } })
    } else if (r.kind === 'consum') setConsums(files.consums.map((c, i) => (i === r.index ? file : c)))
    else setFiles({ [r.kind]: file })
  }
  const pick = async (r: FileRow) => {
    const f = await api.pick(r.kind, r.file)
    if (f) setPath(r, f)
  }
  const label = (r: FileRow) => (r.kind === 'consum' ? (files.consums.length > 1 ? t('files.consumN', { n: r.index + 1 }) : t('files.consum')) : t(`files.${r.kind}`))
  /** Пример пути: в Google Drive — имя файла, на сетевом диске — в общей папке, на этом компьютере — в «Документах». */
  const placeholder = (kind: FileKind) => (drive ? DEFAULT_FILE_NAMES[kind] : examplePath(settings, target, windows, documents, DEFAULT_FILE_NAMES[kind]))

  const probeCheck = checks[`${target}:probe`]
  const probeSheets = (probeCheck && probeCheck !== 'busy' ? probeCheck.sheets : undefined) ?? []
  const sheetOptions = [
    { value: '', label: t('probeSheet.auto', { year }) },
    ...probeSheets.map((n) => ({ value: n, label: n })),
    ...(settings.sheet && !probeSheets.includes(settings.sheet) ? [{ value: settings.sheet, label: t('probeSheet.missing', { sheet: settings.sheet }) }] : []),
  ]

  return (
    <FormSection title={t('files.title')} icon={<TableIcon />} hint={drive ? t('googleDrive.hint') : t('files.hint')}>
      {drive && <DriveFolderField settings={settings} />}
      {rows.map((r) => {
        const c = checks[r.id]
        const locked = settings.locked[r.kind]
        const removable = r.kind === 'consum' && files.consums.length > 1
        const check = checkAction(c, <TableIcon />, t('files.check'), !r.file, () => recheck(r))
        const remove = { icon: <TrashIcon />, label: t('files.remove'), disabled: locked, onClick: () => setConsums(files.consums.filter((_, i) => i !== r.index)) }
        return (
          <div key={r.id} className="file-field">
            <Field label={label(r)} required>
              <ActionTextInput
                placeholder={placeholder(r.kind)}
                value={r.file}
                onChange={(v) => setPath(r, cleanPath(v))}
                locked={locked}
                disabled={offline}
                aria-required="true"
                className={!r.file && !offline ? 'is-invalid' : undefined}
                action={[
                  lockAction(settings, r.kind, t),
                  // в Google Drive файл задаётся именем в папке — выбора файла на этом компьютере нет
                  ...(drive ? [] : [{ icon: <FolderIcon />, label: t('files.pick'), disabled: locked, onClick: () => void pick(r) }]),
                  removable ? remove : check,
                ]}
              />
            </Field>
            <div className="storage-check" role="status">
              <CheckStatus check={c} busyLabel={t('files.checking')} />
            </div>
          </div>
        )
      })}
      {!desk && (
        <Field label={t('probeSheet.label')}>
          <SelectInput value={settings.sheet} options={sheetOptions} disabled={offline} onChange={(sheet) => settingsStore.update({ sheet })} />
        </Field>
      )}
    </FormSection>
  )
}
