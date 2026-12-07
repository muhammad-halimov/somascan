/**
 * Вкладка «Расширенные»: таймер, правила (только у цеха), подписи (только у контроля качества: технолога, лаборанта
 * и цеха — `WORKPLACE_SIGNATURES`), резервные копии (как в мобильном приложении), действия (разовые прогоны, миграция,
 * откат, переключатели), система (язык, тема, автозапуск, трей) и «О приложении» с версией в конце.
 * У контроля качества нет правил выбора плавки, миграции ID, подключения новых проектов и ручных привязок — это
 * настройки цеха. Таблицу лаборатории программа только читает, как есть: разовый прогон — «Прочитать таблицу».
 * В текстах вместо Consum, Sarjele и Probe — таблица рабочего места (перевод с контекстом рабочего места: `_calitate`).
 */
import { useEffect, useState, type ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { CalendarIcon, ClockIcon, FactoryIcon, FileIcon, FlagGB, FlagRO, FlagRU, FlagTJ, InfoIcon, LinkIcon, ListIcon, MonitorIcon, MoonIcon, PlayIcon, RefreshIcon, ResetIcon, SignatureIcon, SunIcon, TableIcon, TrashIcon, WrenchIcon } from '@/components/icons/Icons'
import { IconButton } from '@/components/ui/Button'
import { ImageViewer } from '@/components/ui/ImageViewer'
import { FormSection, Notice, StatusBadge } from '@/components/ui/Layout'
import { List, ListItem, LockedSwitchItem, Switch } from '@/components/ui/List'
import { Tabs } from '@/components/ui/Tabs'
import { useLocale, useMessages } from '@/app/i18n'
import { api, appInfoStore, runStore, settingsStore, useSettings, useStore } from '@/app/state'
import { isBeforeRestore, stampTime } from '@/shared/backups'
import type { Message } from '@/shared/messages'
import type { ActionName, SignatureImage } from '@/shared/protocol'
import { isAtelier, LANGUAGES, WORKPLACE_SIGNATURES, type AppSettings, type Language, type Signature } from '@/shared/settings'
import './settings.css'

/** Интервалы проверки и паузы после изменения, с (до 10 с). */
const INTERVALS = [2, 3, 5, 10]
const SETTLES = [1, 3, 5, 10]
/** Сроки хранения копий, дн. (как в мобильном приложении). */
const BACKUP_DAYS = [7, 30, 90, 365]

/** Языки: название на самом языке и флаг. */
const LANGUAGE_OPTIONS: Record<Language, { name: string; flag: ComponentType }> = {
  en: { name: 'English', flag: FlagGB },
  ro: { name: 'Română', flag: FlagRO },
  tj: { name: 'Тоҷикӣ', flag: FlagTJ },
  ru: { name: 'Русский', flag: FlagRU },
}

/** Вкладка «Расширенные». */
export function SettingsScreen({ goHome }: { goHome: () => void }) {
  const settings = useSettings()
  const run = useStore(runStore)
  const atelier = isAtelier(settings.workplace)
  return (
    <>
      <TimerSection settings={settings} />
      {atelier && <RulesSection settings={settings} />}
      <SignaturesSection settings={settings} />
      <BackupsSection settings={settings} />
      <ActionsSection settings={settings} busy={!!run.busy} goHome={goHome} />
      <SystemSection settings={settings} />
      <AboutSection />
    </>
  )
}

/** Интервал проверки и, у цеха, пауза после изменения Consum (у контроля качества — только интервал просмотра Betsy). */
function TimerSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('settings')
  const seconds = (values: number[]) => values.map((s) => ({ value: s, label: t('timer.seconds', { n: s }), icon: <ClockIcon /> }))
  return (
    <FormSection title={t('timer.title')} icon={<RefreshIcon />} hint={t('timer.hint', { context: settings.workplace })}>
      <span className="form-section-hint">{t('timer.interval')}</span>
      <Tabs label={t('timer.interval')} value={settings.intervalSec} options={seconds(INTERVALS)} onChange={(intervalSec) => settingsStore.update({ intervalSec })} />
      {isAtelier(settings.workplace) && (
        <>
          <span className="form-section-hint">{t('timer.settle')}</span>
          <Tabs label={t('timer.settle')} value={settings.settleSec} options={seconds(SETTLES)} onChange={(settleSec) => settingsStore.update({ settleSec })} />
        </>
      )}
    </FormSection>
  )
}

/** С какой плавки брать металл. */
function RulesSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('settings')
  return (
    <FormSection title={t('rules.title')} icon={<ListIcon />}>
      <span className="form-section-hint">{t('rules.heat')}</span>
      <Tabs
        label={t('rules.heatLabel')}
        value={settings.rule}
        options={[
          { value: 'latest', label: t('rules.latest'), icon: <ListIcon /> },
          { value: 'oldest', label: t('rules.oldest'), icon: <CalendarIcon /> },
        ]}
        onChange={(rule) => settingsStore.update({ rule })}
      />
    </FormSection>
  )
}

/**
 * Подписи рабочего места (`WORKPLACE_SIGNATURES`) в одном блоке, в ряд поровну: у контроля качества — технолога,
 * лаборанта и цеха (все идут в фишу). У цеха подписей нет — блока нет.
 */
function SignaturesSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('settings')
  const owners = WORKPLACE_SIGNATURES[settings.workplace]
  if (owners.length === 0) return null
  return (
    <FormSection title={t('signature.title')} icon={<SignatureIcon />} hint={t('signature.hint')}>
      <div className="signature-grid">
        {owners.map((owner) => (
          <SignaturePane key={owner} owner={owner} file={settings.signatures[owner]} />
        ))}
      </div>
    </FormSection>
  )
}

/**
 * Одна подпись: чья, справа от названия — значки «Выбрать» (или «Заменить», круговые стрелки) и «Убрать»
 * (с подтверждением; без подписи — недоступен), под ними превью. Названия значков — во всплывающих подсказках.
 * Изображение с прозрачным фоном хранится в папке данных программы (`host/SignatureService`). Превью — на белом
 * листе в клетку в любой теме (`--paper-sheet`): тёмная подпись не сливается с тёмным окном, а клетка показывает,
 * где фон прозрачный. Щелчок по превью открывает подпись на всё окно (`ImageViewer`, как просмотр фото мобильного
 * приложения).
 */
function SignaturePane({ owner, file }: { owner: Signature; file: string }) {
  const { t } = useTranslation('settings')
  const format = useMessages()
  const [image, setImage] = useState<SignatureImage | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [viewing, setViewing] = useState(false)
  // путь меняется при каждой замене — превью перечитывается
  useEffect(() => {
    let live = true
    if (!file) setImage(null)
    else void api.signature(owner).then((img) => live && setImage(img))
    return () => {
      live = false
    }
  }, [file, owner])
  const pick = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api.pickSignature(owner)
      if (r && !r.ok && r.error) setError(r.error)
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    const ok = await api.confirm({ title: t('signature.removeTitle'), message: t('signature.removeMessage'), ok: t('signature.remove'), cancel: t('actions.cancel') })
    if (!ok) return
    setError(null)
    await api.removeSignature(owner)
  }
  const name = t(`signature.owner.${owner}`)
  const title = `${t('signature.alt')}: ${name}`
  return (
    <div className="signature-pane">
      <div className="signature-head">
        <span className="signature-owner">{name}</span>
        <div className="signature-actions">
          <IconButton icon={<RefreshIcon />} label={`${file ? t('signature.replace') : t('signature.pick')}: ${name}`} busy={busy} onClick={() => void pick()} />
          <IconButton icon={<TrashIcon />} tone="danger" label={`${t('signature.removeLabel')}: ${name}`} disabled={!file} onClick={() => void remove()} />
        </div>
      </div>
      {image ? (
        <button type="button" className="signature-preview" aria-label={`${t('signature.open')}: ${name}`} title={t('signature.open')} onClick={() => setViewing(true)}>
          <img src={image.dataUrl} alt="" />
        </button>
      ) : (
        <div className="signature-preview is-empty">
          <span>{t('signature.empty')}</span>
        </div>
      )}
      {error && (
        <div className="signature-status" role="status">
          <StatusBadge tone="danger">{format(error)}</StatusBadge>
        </div>
      )}
      {viewing && image && <ImageViewer src={image.dataUrl} title={title} naturalSize={image} paper onClosed={() => setViewing(false)} />}
    </div>
  )
}

/** Сколько хранить копии таблиц — как «Резервные копии» мобильного приложения. */
function BackupsSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('settings')
  return (
    <FormSection title={t('backups.title')} icon={<ClockIcon />} hint={t('backups.hint', { context: settings.workplace })}>
      <span className="form-section-hint">{t('backups.keep', { context: settings.workplace })}</span>
      <Tabs
        label={t('backups.keep', { context: settings.workplace })}
        value={settings.backupDays}
        options={BACKUP_DAYS.map((count) => ({ value: count, label: t('backups.days', { count }), icon: <CalendarIcon /> }))}
        onChange={(backupDays) => settingsStore.update({ backupDays })}
      />
    </FormSection>
  )
}

/** Разовые прогоны, миграция ID (у цеха), запись в открытые файлы, новые проекты, ручные привязки, откат из бэкапа. */
function ActionsSection({ settings, busy, goHome }: { settings: AppSettings; busy: boolean; goHome: () => void }) {
  const { t } = useTranslation('settings')
  const { dateTime } = useLocale()
  const [backups, setBackups] = useState<string[] | null>(null)
  const [guardLocked, setGuardLocked] = useState(true)
  const context = settings.workplace
  const atelier = isAtelier(context)

  const act = async (name: ActionName) => {
    if (name === 'write' || name === 'migrate-write') {
      const ok = await api.confirm({
        title: t('actions.confirmWriteTitle'),
        message: name === 'write' ? t('actions.confirmWrite') : t('actions.confirmMigrate'),
        ok: t('actions.confirmWriteOk'),
        cancel: t('actions.cancel'),
      })
      if (!ok) return
    }
    goHome()
    void api.action(name)
  }
  const restore = async (stamp: string) => {
    const when = isBeforeRestore(stamp) ? stamp : dateTime(stampTime(stamp))
    const ok = await api.confirm({ title: t('actions.confirmRestoreTitle'), message: t('actions.confirmRestore', { stamp: when, context }), ok: t('actions.confirmRestoreOk'), cancel: t('actions.cancel') })
    if (!ok) return
    goHome()
    void api.restore(stamp)
  }

  return (
    <FormSection title={t('actions.title')} icon={<WrenchIcon />} hint={t('actions.hint')}>
      <List label={t('actions.title')}>
        <ListItem leading={<PlayIcon />} primary={t('actions.plan', { context })} secondary={t('actions.planHint', { context })} onClick={() => void act('plan')} disabled={busy} />
        {atelier && <ListItem leading={<PlayIcon />} primary={t('actions.write')} secondary={t('actions.writeHint')} onClick={() => void act('write')} disabled={busy} />}
        {/* миграция ID — у цеха; таблицу лаборатории программа читает как есть */}
        {atelier && (
          <>
            <ListItem leading={<TableIcon />} primary={t('actions.migratePlan')} secondary={t('actions.migratePlanHint')} onClick={() => void act('migrate-plan')} disabled={busy} />
            <ListItem leading={<TableIcon />} primary={t('actions.migrateWrite')} secondary={t('actions.migrateWriteHint')} onClick={() => void act('migrate-write')} disabled={busy} />
          </>
        )}
        {/* переключатель за замком (замок закрывается снова при уходе с вкладки) */}
        <LockedSwitchItem
          leading={<FileIcon />}
          primary={t('actions.guard')}
          secondary={t('actions.guardHint', { context })}
          on={settings.guardOpenFiles}
          onToggle={() => settingsStore.update({ guardOpenFiles: !settings.guardOpenFiles })}
          locked={guardLocked}
          onLockToggle={() => setGuardLocked(!guardLocked)}
          unlockLabel={t('actions.guardUnlock')}
          lockLabel={t('actions.guardLock')}
        />
        {atelier && (
          <>
            <ListItem
              itemRole="checkbox"
              leading={<FactoryIcon />}
              primary={t('actions.autoProjects')}
              secondary={t('actions.autoProjectsHint')}
              selected={settings.autoProjects}
              trailing={<Switch on={settings.autoProjects} />}
              onClick={() => settingsStore.update({ autoProjects: !settings.autoProjects })}
            />
            <ListItem leading={<LinkIcon />} primary={t('actions.links')} secondary={t('actions.linksHint')} onClick={() => void api.open('links')} />
          </>
        )}
        <ListItem leading={<ResetIcon />} primary={t('actions.restore')} secondary={backups ? t('actions.restoreOpen') : t('actions.restoreHint')} expanded={!!backups} onClick={() => void (async () => setBackups(backups ? null : await api.backups()))()} disabled={busy} />
      </List>
      {backups &&
        (backups.length === 0 ? (
          <Notice>{t('actions.noBackups')}</Notice>
        ) : (
          <List label={t('actions.backups')} className="backup-list">
            {backups.map((b) => (
              <ListItem key={b} leading={<ClockIcon />} primary={isBeforeRestore(b) ? t('actions.beforeRestore') : dateTime(stampTime(b))} secondary={b} onClick={() => void restore(b)} />
            ))}
          </List>
        ))}
    </FormSection>
  )
}

/** Язык, тема, автозапуск, трей, звуки. */
function SystemSection({ settings }: { settings: AppSettings }) {
  const { t } = useTranslation('settings')
  const toggle = (key: 'openAtLogin' | 'startMinimized' | 'trayMinimize' | 'sounds') => settingsStore.update({ [key]: !settings[key] })
  return (
    <FormSection title={t('system.title')} icon={<SunIcon />}>
      <span className="form-section-hint">{t('system.language')}</span>
      <Tabs
        label={t('system.language')}
        value={settings.language}
        options={LANGUAGES.map((code) => {
          const { name, flag: Flag } = LANGUAGE_OPTIONS[code]
          return { value: code, label: name, icon: <Flag /> }
        })}
        onChange={(language) => settingsStore.update({ language })}
      />
      <span className="form-section-hint">{t('system.theme')}</span>
      <Tabs
        label={t('system.theme')}
        value={settings.theme}
        options={[
          { value: 'system', label: t('system.themeSystem'), icon: <MonitorIcon /> },
          { value: 'light', label: t('system.themeLight'), icon: <SunIcon /> },
          { value: 'dark', label: t('system.themeDark'), icon: <MoonIcon /> },
        ]}
        onChange={(theme) => settingsStore.update({ theme })}
      />
      <List label={t('system.title')}>
        <ListItem itemRole="checkbox" primary={t('system.login')} secondary={t('system.loginHint')} selected={settings.openAtLogin} trailing={<Switch on={settings.openAtLogin} />} onClick={() => toggle('openAtLogin')} />
        <ListItem itemRole="checkbox" primary={t('system.startMinimized')} secondary={t('system.startMinimizedHint')} selected={settings.startMinimized} trailing={<Switch on={settings.startMinimized} />} onClick={() => toggle('startMinimized')} />
        <ListItem itemRole="checkbox" primary={t('system.tray')} secondary={t('system.trayHint')} selected={settings.trayMinimize} trailing={<Switch on={settings.trayMinimize} />} onClick={() => toggle('trayMinimize')} />
        <ListItem itemRole="checkbox" primary={t('system.sounds')} secondary={t('system.soundsHint')} selected={settings.sounds} trailing={<Switch on={settings.sounds} />} onClick={() => toggle('sounds')} />
      </List>
    </FormSection>
  )
}

/** Версия программы — в конце, как «О приложении» мобильного приложения. */
function AboutSection() {
  const { t } = useTranslation('settings')
  const info = useStore(appInfoStore)
  return (
    <FormSection title={t('about.title')} icon={<InfoIcon />}>
      <p className="app-version">{t('about.version', { version: info.version })}</p>
    </FormSection>
  )
}
