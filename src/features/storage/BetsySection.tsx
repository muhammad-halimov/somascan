/**
 * Рапорты Betsy на вкладке «Хранилище»: директория рапортов («Запись» пишет в последний рапорт в ней) или,
 * с переключателем «Вручную» справа в заголовке, конкретный рапорт; у контроля качества — директория, куда ложится
 * фиша из Betsy («Вручную» нет). Замок, выбор директории (рапорта) и проверка — как у таблиц; итог проверки —
 * последний рапорт и его элемент (путь пуст — строки итога нет). У Google Drive — путь на этом компьютере.
 */
import { useTranslation } from 'react-i18next'
import { FileIcon, FolderIcon } from '@/components/icons/Icons'
import { ActionTextInput } from '@/components/ui/Inputs'
import { Field, FormSection } from '@/components/ui/Layout'
import { Switch } from '@/components/ui/List'
import { api, settingsStore } from '@/app/state'
import { betsyManual, isBetsyOutput, type AppSettings, type StorageTarget } from '@/shared/settings'
import { CheckStatus, checkAction, lockAction } from './fieldParts'
import { BETSY_DIR, BETSY_REPORT, cleanPath, examplePath } from './paths'
import { useBetsyCheck, type BetsyKind } from './useStorageChecks'

/** Свойства `BetsySection`. */
interface BetsySectionProps {
  settings: AppSettings
  /** Место хранения на экране (путь свой у каждого). */
  target: StorageTarget
  /** Окно в Windows (другие примеры путей). */
  windows: boolean
  /** Папка «Документы» этого компьютера — пример локального пути. */
  documents: string
  /** Сетевой диск не подключён: рапорты на нём недоступны. */
  offline: boolean
}

/** Рапорты Betsy: путь к директории или рапорту под замком, выбор и проверка. */
export function BetsySection({ settings, target, windows, documents, offline }: BetsySectionProps) {
  const { t } = useTranslation('storage')
  const { dirs, files } = settings.betsy
  const output = isBetsyOutput(settings.workplace)
  const manual = betsyManual(settings)
  const kind: BetsyKind = output ? 'output' : manual ? 'file' : 'dir'
  const value = manual ? files[target] : dirs[target]
  const locked = settings.locked.betsy
  const { check, run } = useBetsyCheck(value, kind, !offline)
  const setValue = (v: string) => settingsStore.update({ betsy: manual ? { files: { ...files, [target]: v } } : { dirs: { ...dirs, [target]: v } } })
  const pick = async () => {
    const p = await api.pickBetsy()
    if (p) setValue(p)
  }
  // пример: директория «Betsy» в общей папке или в «Документах», вручную — рапорт в ней
  const placeholder = examplePath(settings, target, windows, documents, BETSY_DIR, ...(manual ? [BETSY_REPORT] : []))
  const hint = { dir: t('betsy.hint'), file: t('betsy.hintManual'), output: t('betsy.hintOutput') }[kind]
  return (
    <FormSection
      title={t('betsy.title')}
      icon={<FileIcon />}
      hint={hint}
      action={
        // переключатель — справа в заголовке, как переключатели «Устройств»; у директории, куда ложится фиша, его нет
        !output && (
          <button type="button" role="switch" aria-checked={manual} className="section-switch" title={t('betsy.manualHint')} disabled={offline || locked} onClick={() => settingsStore.update({ betsy: { manual: !manual } })}>
            <span>{t('betsy.manual')}</span>
            <Switch on={manual} />
          </button>
        )
      }
    >
      <div className="file-field">
        <Field label={manual ? t('betsy.file') : t('betsy.dir')}>
          <ActionTextInput
            placeholder={placeholder}
            value={value}
            onChange={(v) => setValue(cleanPath(v))}
            locked={locked}
            disabled={offline}
            action={[
              lockAction(settings, 'betsy', t, 'betsy'),
              { icon: <FolderIcon />, label: manual ? t('betsy.pickFile') : t('betsy.pickDir'), disabled: locked, onClick: () => void pick() },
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
