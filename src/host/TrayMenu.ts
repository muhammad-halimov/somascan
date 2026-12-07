/**
 * Значок в трее (в строке меню на macOS): состояние, «Старт / Стоп», «Запись», режим записи, последние записи журнала.
 * Тексты — на языке интерфейса (коды `tray.*`). Меню перестраивается не чаще раза в `REFRESH_MS`.
 */
import path from 'node:path'
import { app, Menu, nativeImage, shell, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import { message, runHeadline, triggerMessage, type MessageCode } from '@/shared/messages'
import { APP_NAME, isCancellable, type JournalEntry } from '@/shared/protocol'
import { canWriteBetsy, isAtelier, LOCALES, usesBetsy } from '@/shared/settings'
import type { AppPaths } from './AppPaths'
import type { Journal } from './Journal'
import type { MainWindow } from './MainWindow'
import type { SettingsStore } from './SettingsStore'
import type { SyncService } from './SyncService'

/** Сколько записей журнала показывать в меню. */
const RECENT_ENTRIES = 6
/** Длина строки журнала в меню. */
const LINE_CHARS = 56
/** Меню перестраивается не чаще, мс: изменения состояния и журнала идут пачками. */
const REFRESH_MS = 250

/** Значки в `AppPaths.assets`: шаблон строки меню macOS и цветной (Windows, Linux). */
const ICON_FILES = { template: 'trayTemplate.png', color: 'tray@2x.png' } as const
/** Размер цветного значка, px: в трее Windows и в Linux. */
const ICON_PX = { windows: 16, linux: 22 } as const

/** Код текста трея. */
type TrayCode = Extract<MessageCode, `tray.${string}`>

/** Что умеет меню. */
export interface TrayActions {
  start(): void
  stop(): void
  /** «Запись» (с подтверждением в окне системы). */
  write(): void
  /** Отмена идущей «Записи». */
  cancelWrite(): void
}

/** Значок и меню трея. */
export class TrayMenu {
  private readonly paths: AppPaths
  private readonly settings: SettingsStore
  private readonly sync: SyncService
  private readonly journal: Journal
  private readonly window: MainWindow
  private readonly actions: TrayActions
  private tray: Tray | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(paths: AppPaths, settings: SettingsStore, sync: SyncService, journal: Journal, window: MainWindow, actions: TrayActions) {
    this.paths = paths
    this.settings = settings
    this.sync = sync
    this.journal = journal
    this.window = window
    this.actions = actions
  }

  /** Есть ли значок. */
  get exists(): boolean {
    return this.tray !== null
  }

  /** Создаёт значок. @returns Ошибка или `null`. */
  create(): string | null {
    try {
      this.tray = new Tray(this.icon())
    } catch (e) {
      this.tray = null
      return (e as Error).message
    }
    this.tray.setContextMenu(this.build())
    this.tray.setToolTip(APP_NAME)
    // Windows/Linux: щелчок по значку показывает / прячет окно; на macOS щелчок открывает меню
    this.tray.on('click', () => {
      if (process.platform === 'darwin') return
      if (this.window.focused) this.window.hide()
      else this.window.show()
    })
    this.refresh()
    return null
  }

  /** Перестраивает меню (с задержкой). */
  refresh(): void {
    if (!this.tray) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      if (!this.tray) return
      this.tray.setContextMenu(this.build())
      this.tray.setToolTip(`${APP_NAME} — ${this.statusText()}`)
    }, REFRESH_MS)
  }

  /** Убирает значок. */
  destroy(): void {
    try {
      this.tray?.destroy()
    } catch {
      // уже убран
    }
    this.tray = null
  }

  /** Текст по коду `tray.*` на языке интерфейса. */
  private t(code: TrayCode, params?: Record<string, string>): string {
    return this.settings.text(message(code, params))
  }

  /** Значок: шаблон для строки меню macOS, цветной 16/22 px для Windows/Linux. */
  private icon(): NativeImage {
    if (process.platform === 'darwin') {
      const img = nativeImage.createFromPath(path.join(this.paths.assets, ICON_FILES.template))
      img.setTemplateImage(true)
      return img
    }
    const size = process.platform === 'win32' ? ICON_PX.windows : ICON_PX.linux
    return nativeImage.createFromPath(path.join(this.paths.assets, ICON_FILES.color)).resize({ width: size, height: size })
  }

  /** Строка состояния. */
  private statusText(): string {
    const run = this.sync.getSnapshot()
    if (run.status === 'stopping') return this.t('tray.stopping')
    if (run.busy) return this.t('tray.busy', { what: this.settings.text(triggerMessage(run.busy)) })
    const { write, workplace } = this.settings.getSnapshot()
    // у цеха — слежение за Consum (с записью или без), у контроля качества — просмотр Betsy
    if (run.status === 'watching') return this.t(usesBetsy(workplace) ? 'tray.watchingBetsy' : write ? 'tray.watchingWrite' : 'tray.watchingDry')
    return this.t('tray.idle')
  }

  /** Запись журнала одной строкой. */
  private entryText(e: JournalEntry): string {
    const text = this.settings.text(e.kind === 'event' ? e.msg : runHeadline(e)) + (e.kind === 'run' && e.file ? ` · ${e.file}` : '')
    const x = text.replace(/\s+/g, ' ').trim()
    return x.length > LINE_CHARS ? x.slice(0, LINE_CHARS - 1) + '…' : x
  }

  /** Меню. */
  private build(): Menu {
    const run = this.sync.getSnapshot()
    const on = run.status === 'watching'
    const stopping = run.status === 'stopping'
    const { language, workplace, write } = this.settings.getSnapshot()
    const locale = LOCALES[language]
    // как на «Главной»: режим записи — только у цеха, «Запись» — у рабочих мест, где она есть
    const atelier = isAtelier(workplace)
    // идёт «Запись» или ждёт очереди — пункт её отменяет; идёт другой прогон — «Запись» встаёт в очередь
    const writing = isCancellable(run.busy) || !!run.queued
    const recent = this.journal.entries.slice(-RECENT_ENTRIES).reverse()
    const hhmm = (t: number) => new Date(t).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const template: MenuItemConstructorOptions[] = [
      { label: APP_NAME, enabled: false },
      { label: this.statusText(), enabled: false },
      ...(run.pending.length ? [{ label: this.t('tray.pending', { files: run.pending.map((f) => path.basename(f)).join(', ') }), enabled: false }] : []),
      { type: 'separator' },
      { label: on || stopping ? this.t('tray.stop') : this.t('tray.start'), enabled: !stopping, click: () => (on ? this.actions.stop() : this.actions.start()) },
      writing
        ? { label: this.t(run.cancelling ? 'tray.cancellingWrite' : 'tray.cancelWrite'), enabled: !run.cancelling, click: () => this.actions.cancelWrite() }
        : { label: this.t('tray.betsyWrite'), enabled: canWriteBetsy(workplace), click: () => this.actions.write() },
      ...(atelier ? [{ label: this.t('tray.write'), type: 'checkbox' as const, checked: write, enabled: !on && !stopping, click: (item: Electron.MenuItem) => this.settings.update({ write: item.checked }) }] : []),
      { type: 'separator' },
      { label: this.t('tray.journal'), enabled: false },
      ...(recent.length ? recent.map((e) => ({ label: `${hhmm(e.t)}  ${this.entryText(e)}`, enabled: false })) : [{ label: this.t('tray.empty'), enabled: false }]),
      { label: this.t('tray.openJournal'), click: () => this.window.show('home') },
      { label: this.t('tray.logFile'), click: () => shell.showItemInFolder(this.paths.logFile) },
      { type: 'separator' },
      { label: this.t('tray.show'), click: () => this.window.show() },
      { type: 'separator' },
      { label: this.t('tray.quit'), click: () => app.quit() },
    ]
    return Menu.buildFromTemplate(template)
  }
}
