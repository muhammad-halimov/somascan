/**
 * Рапорты Betsy на вкладке «Хранилище» (контроль качества): директория, куда «Запись» кладёт фишу из Betsy.
 * Замок, выбор директории и проверка — как у таблиц; итог проверки — есть ли директория, можно ли в неё писать
 * и сколько в ней рапортов (путь пуст — строки итога нет). У каждого места хранения путь свой.
 */
import { useTranslation } from 'react-i18next'
import { FileIcon, FolderIcon } from '@/components/icons/Icons'
import { ActionTextInput } from '@/components/ui/Inputs'
import { Field, FormSection } from '@/components/ui/Layout'
import { api, settingsStore } from '@/app/state'
import type { AppSettings, StorageTarget } from '@/shared/settings'
import { CheckStatus, checkAction, lockAction } from './fieldParts'
import { BETSY_DIR, cleanPath, examplePath } from './paths'
import { useBetsyCheck } from './useStorageChecks'

/** Свойства `BetsySection`. */
interface BetsySectionProps {
  settings: AppSettings
  /** Место хранения на экране (путь свой у каждого). */
  target: StorageTarget
  /** Окно в Windows (другие примеры путей). */
  windows: boolean
  /** Папка «Документы» этого компьютера — пример локального пути. */
  documents: string
  /** Сетевой диск не подключён: директория на нём недоступна. */
  offline: boolean
}

/** Директория рапортов Betsy: путь под замком, выбор и проверка. */
export function BetsySection({ settings, target, windows, documents, offline }: BetsySectionProps) {
  const { t } = useTranslation('storage')
  const { dirs } = settings.betsy
  const value = dirs[target]
  const locked = settings.locked.betsy
  const { check, run } = useBetsyCheck(value, !offline)
  const setValue = (v: string) => settingsStore.update({ betsy: { dirs: { ...dirs, [target]: v } } })
  const pick = async () => {
    const p = await api.pickBetsy()
    if (p) setValue(p)
  }
  return (
    <FormSection title={t('betsy.title')} icon={<FileIcon />} hint={t('betsy.hint')}>
      <div className="file-field">
        <Field label={t('betsy.dir')}>
          <ActionTextInput
            // пример: директория «Betsy» в общей папке или в «Документах»
            placeholder={examplePath(settings, target, windows, documents, BETSY_DIR)}
            value={value}
            onChange={(v) => setValue(cleanPath(v))}
            locked={locked}
            disabled={offline}
            action={[
              lockAction(settings, 'betsy', t, 'betsy'),
              { icon: <FolderIcon />, label: t('betsy.pickDir'), disabled: locked, onClick: () => void pick() },
              checkAction(check, <FileIcon />, t('betsy.check'), !value, () => void run()),
            ]}
          />
        </Field>
        {/* путь пуст — строки итога нет: подсказка сразу под полем */}
        {check && (
          <div className="storage-check" role="status">
            <CheckStatus check={check} busyLabel={t('betsy.checking')} />
          </div>
        )}
      </div>
    </FormSection>
  )
}
