/**
 * Службы главного процесса и их связи: кто от кого зависит и кто кому сообщает об изменениях.
 *
 *   SettingsStore    настройки (`state.json`)          → окно, трей
 *   Journal          события и прогоны (`log.txt`)     → окно, трей
 *   SyncService      прогоны движка и их состояние     → окно, трей
 *   ConsumWatcher    слежение рабочего места (Consum цеха, просмотр Betsy у качества)
 *   BetsyObserver    просмотр Betsy: выделение на доске — в журнал (контроль качества, «Старт»)
 *   EngineRunner     запуск движка
 *   LinksService     вкладка «Связи»: чтение связей, ручные привязки (`links.json`)
 *   StorageService   вкладка «Хранилище»: проверка таблиц, сетевой диск (`SmbShare`, и подключение перед работой)
 *   SignatureService подписи рабочих мест: изображения с прозрачным фоном в папке данных
 *   DriveService     Google Drive: вход, скачивание таблиц перед прогоном и выгрузка после
 *   PhoneBridge      мост с телефонами: бирки из копии Probe в Google Drive — в Probe, Probe — на место копии
 *   MainWindow, TrayMenu
 *
 * Зависимости передаются конструкторам (службы создаются в таком порядке, что нужные уже есть); после создания
 * (`wire`) задаются только взаимные связи: язык журнала ↔ настройки, пути копии Google Drive ↔ настройки,
 * внеочередная проверка моста ↔ слежение, «Запись» ↔ слежение (уступает ей), окно ↔ трей.
 */
import { app, shell } from 'electron'
import { message, type MessageCode, type MessageParam } from '@/shared/messages'
import { IPC, type ActionResult } from '@/shared/protocol'
import { betsyDir, canPrintBetsy, canWriteBetsy, usesBetsy } from '@/shared/settings'
import { BetsyObserver } from './BetsyObserver'
import { AppPaths } from './AppPaths'
import { ConsumWatcher } from './ConsumWatcher'
import { confirmBox } from './dialogs'
import { DriveService } from './drive/DriveService'
import { EngineRunner } from './EngineRunner'
import { Journal } from './Journal'
import { LinksService } from './LinksService'
import { MainWindow } from './MainWindow'
import { PhoneBridge } from './PhoneBridge'
import { SettingsStore } from './SettingsStore'
import { SignatureService } from './SignatureService'
import { StorageService } from './StorageService'
import { SyncService } from './SyncService'
import { TrayMenu } from './TrayMenu'

/** Службы главного процесса. */
export class HostServices {
  readonly paths = new AppPaths()
  readonly journal = new Journal(this.paths.logFile)
  readonly settings = new SettingsStore(
    this.paths.stateFile,
    (error) => this.journal.event('err', message('event.settingsNotSaved', { error })),
    (kind) => this.journal.event('warn', message(kind === 'smb' ? 'event.smbPasswordLocked' : 'event.driveTokenLocked')),
  )
  readonly runner = new EngineRunner(this.paths, this.settings, this.journal)
  readonly drive = new DriveService(this.paths, this.settings, this.journal, (url) => void shell.openExternal(url), () => this.returnToApp())
  readonly storage = new StorageService(this.settings, this.drive, this.journal)
  readonly window = new MainWindow(this.paths, this.settings, (problem) => this.journal.event('err', problem))
  readonly sync = new SyncService(this.settings, this.journal, this.runner, { remote: this.drive, share: this.storage, stepAside: () => this.window.stepAside() })
  readonly betsy = new BetsyObserver(this.journal)
  readonly bridge = new PhoneBridge(this.paths, this.settings, this.journal, this.sync, this.drive)
  readonly watcher = new ConsumWatcher(this.settings, this.journal, this.sync, { remote: this.drive, bridge: this.bridge, betsy: this.betsy })
  readonly links = new LinksService(this.paths.linksFile, this.settings, this.runner, this.sync, this.journal)
  readonly signatures = new SignatureService(this.paths, this.settings, this.journal)
  readonly tray = new TrayMenu(this.paths, this.settings, this.sync, this.journal, this.window, {
    start: () => void this.watcher.start(),
    stop: () => this.watcher.stop(),
    write: () => void this.writeBetsy(),
    cancelWrite: () => void this.sync.cancelWrite(),
  })

  /**
   * «Запись» (окно, трей): у контроля качества — печать фиши из Betsy после подтверждения в окне системы (куда ляжет
   * фиша); директория не задана, «Записи» у рабочего места нет или печать из Betsy здесь невозможна
   * (`canPrintBetsy`) — сразу (причина — в журнале). Окно на время печати убирает сам прогон (`SyncService`).
   * Пока оператор читает вопрос о печати, её движок уже запущен и готовится (`SyncService.warmPrint`): после «Да»
   * печать начинается сразу, после отказа запасной движок закрывается.
   */
  async writeBetsy(): Promise<ActionResult> {
    const s = this.settings.getSnapshot()
    const dir = betsyDir(s)
    const text = (code: MessageCode, params?: Record<string, MessageParam>) => this.settings.text(message(code, params))
    if (!canWriteBetsy(s.workplace) || !dir || !canPrintBetsy(process.platform)) return this.sync.writeBetsy()
    this.sync.warmPrint()
    try {
      const ok = await confirmBox(this.window.win, {
        title: text('confirm.printTitle'),
        message: text('confirm.print', { path: dir }),
        ok: text('confirm.printOk'),
        cancel: text('tray.cancel'),
      })
      return ok ? await this.sync.writeBetsy() : { ok: false }
    } finally {
      // не взят печатью (отказ, снята с очереди, не началась) — закрывается; взят — закрывать нечего
      this.sync.dropWarm()
    }
  }

  /** Окно — на передний план поверх браузера (после входа в Google): в macOS программу нужно ещё и активировать. */
  private returnToApp(): void {
    this.window.show()
    if (process.platform === 'darwin') app.focus({ steal: true })
  }

  /**
   * Контроль качества в Windows: драйвер окон поднимается заранее (первый раз — сборка, до минуты) и ждёт «Старт»
   * (`BetsyObserver.prepare`). При запуске программы — когда окно загрузилось, чтобы не спорить с ним за компьютер.
   */
  prepareBetsy(): void {
    if (usesBetsy(this.settings.getSnapshot().workplace)) this.betsy.prepare()
  }

  /** Задаёт взаимные связи служб и связывает изменения состояния с окном и треем. */
  wire(): void {
    this.journal.language = () => this.settings.getSnapshot().language
    this.settings.resolveDrive = (folder, names) => this.drive.mirror.resolve(folder, names)
    this.bridge.wake = () => this.watcher.wake()
    this.sync.yieldToWrite = () => this.watcher.yieldToWrite()
    this.window.hasTray = () => this.tray.exists
    this.window.onVisibilityChange = () => this.tray.refresh()
    this.settings.subscribe(() => {
      this.prepareBetsy()
      this.window.send(IPC.settings, this.settings.publicSettings())
      this.tray.refresh()
      this.bridge.refreshBell()
    })
    this.sync.subscribe(() => {
      this.bridge.refreshBell()
      this.window.send(IPC.run, this.sync.getSnapshot())
      this.tray.refresh()
    })
    this.journal.subscribe((entry) => {
      this.window.send(IPC.journal, entry)
      this.tray.refresh()
    })
    this.bridge.refreshBell()
  }
}
