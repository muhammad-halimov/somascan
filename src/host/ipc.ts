/**
 * Обработчики вызовов окна (`window.api`, см. `preload.ts`). Каналы — `IPC` из `shared/protocol`.
 * Здесь — окна выбора файлов и передача вызовов службам; что выполняется у рабочего места, решают службы
 * (`SyncService.action`, `HostServices.writeBetsy`).
 */
import path from 'node:path'
import { app, dialog, ipcMain, nativeTheme, shell, type OpenDialogOptions } from 'electron'
import { LAB_EXTENSIONS } from '@/shared/laborator'
import { message } from '@/shared/messages'
import { IPC, type ActionName, type BellEvent, type InitData, type OpenTarget } from '@/shared/protocol'
import { betsyDir, deskOfTable, isDeskTable, isOneOf, MAC_VOLUMES, SIGNATURES, uncPath, workplaceTarget, type FileKind, type SettingsPatch, type Signature, type StorageTarget } from '@/shared/settings'
import { confirmBox } from './dialogs'
import type { HostServices } from './HostServices'

/** Сколько записей журнала отдавать окну при открытии. */
const INIT_ENTRIES = 300

/** Применяет тему окна. */
export function applyTheme(theme: string): void {
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system'
}

/** Регистрирует обработчики. */
export function registerIpc(h: HostServices): void {
  const { settings, journal, sync, watcher, links, storage, window, paths, drive, bridge, signatures } = h

  ipcMain.handle(IPC.init, (): InitData => ({
    settings: settings.publicSettings(),
    run: sync.getSnapshot(),
    journal: journal.entries.slice(-INIT_ENTRIES),
    version: app.getVersion(),
    year: new Date().getFullYear(),
    platform: process.platform,
    documents: app.getPath('documents'),
  }))

  ipcMain.handle(IPC.setSettings, (_e, patch: SettingsPatch) => {
    const keys = settings.apply(patch)
    const s = settings.getSnapshot()
    if (keys.includes('theme')) applyTheme(s.theme)
    if (keys.includes('openAtLogin')) app.setLoginItemSettings({ openAtLogin: s.openAtLogin })
    if (keys.includes('intervalSec') && watcher.active) watcher.scheduleNext()
    return settings.publicSettings()
  })

  ipcMain.handle(IPC.start, () => watcher.start())
  ipcMain.handle(IPC.stop, () => watcher.stop())

  /**
   * Окно выбора файла или папки: начинается в `dir`, иначе — на сетевом диске (куда он подключён, иначе общая
   * папка, без неё — сервер: видны его папки), иначе — в «Документах».
   * @returns Путь или `null` — выбор отменён.
   */
  const choose = async (dir: string, target: StorageTarget, options: OpenDialogOptions): Promise<string | null> => {
    const s = settings.getSnapshot()
    const smbDir = storage.smb.mountPoint ?? (process.platform === 'win32' ? (s.smb.host ? uncPath(s.smb) : '') : MAC_VOLUMES)
    const defaultPath = dir || (target === 'smb' && smbDir) || app.getPath('documents')
    const r = window.win ? await dialog.showOpenDialog(window.win, { ...options, defaultPath }) : await dialog.showOpenDialog({ ...options, defaultPath })
    return r.canceled ? null : r.filePaths[0] ?? null
  }

  ipcMain.handle(IPC.pick, (_e, kind: FileKind, current?: string) => {
    const s = settings.getSnapshot()
    const f = settings.files()
    // таблица рабочего места с одной таблицей (лаборатории у качества) — со своим местом хранения, рядом с таблицами
    // цеха её не ищем
    const desk = isDeskTable(kind) ? deskOfTable(kind) : null
    const cur = current || (desk ? '' : (kind === 'sarjele' || kind === 'probe' ? f[kind] : '') || settings.consumFiles()[0] || f.sarjele) || ''
    // таблица лаборатории бывает и .xls (Excel 97–2003)
    const extensions = desk ? [...LAB_EXTENSIONS] : ['xlsx', 'xlsm']
    return choose(cur && path.dirname(cur), desk ? s.desks[desk].target : s.target, { properties: ['openFile'], filters: [{ name: 'Excel', extensions }] })
  })

  ipcMain.handle(IPC.check, (_e, kind: FileKind, file?: string) => storage.check(kind, file))

  // директория рапортов Betsy: куда ложится напечатанная фиша
  ipcMain.handle(IPC.pickBetsy, () => {
    const s = settings.getSnapshot()
    return choose(betsyDir(s), workplaceTarget(s), { properties: ['openDirectory'] })
  })
  ipcMain.handle(IPC.checkBetsyDir, (_e, dir: string) => storage.checkBetsyDir(dir))
  ipcMain.handle(IPC.writeBetsy, () => h.writeBetsy())
  ipcMain.handle(IPC.cancelWrite, () => sync.cancelWrite())

  ipcMain.handle(IPC.action, (_e, name: ActionName) => sync.action(name))

  ipcMain.handle(IPC.backups, () => sync.backups())
  ipcMain.handle(IPC.scan, () => links.scan())
  ipcMain.handle(IPC.setLink, (_e, project: string, name: string, value: string | null) => links.set(project, name, value))
  ipcMain.handle(IPC.createSheets, () => sync.createSheets())

  ipcMain.handle(IPC.restore, async (_e, stamp: string) => {
    const r = await sync.restore(stamp)
    await watcher.resnapshot()
    return r
  })

  ipcMain.handle(IPC.confirm, (_e, { title, message: text, ok, cancel }: { title: string; message: string; ok?: string; cancel?: string }) =>
    confirmBox(window.win, { title, message: text, ok: ok || settings.text(message('tray.ok')), cancel: cancel || settings.text(message('tray.cancel')) }),
  )

  ipcMain.handle(IPC.mountSmb, () => storage.mount())
  ipcMain.handle(IPC.smbStatus, () => storage.smb.status())
  ipcMain.handle(IPC.signature, (_e, owner: Signature) => (isOneOf(SIGNATURES)(owner) ? signatures.preview(owner) : null))
  ipcMain.handle(IPC.pickSignature, (_e, owner: Signature) => (isOneOf(SIGNATURES)(owner) ? signatures.pick(owner, window.win) : null))
  ipcMain.handle(IPC.removeSignature, (_e, owner: Signature) => (isOneOf(SIGNATURES)(owner) ? signatures.remove(owner) : undefined))

  ipcMain.handle(IPC.smbPassword, () => settings.smbPassword())

  ipcMain.handle(IPC.driveSignIn, () => drive.signIn())
  ipcMain.handle(IPC.driveSignOut, () => drive.signOut())
  ipcMain.handle(IPC.bridgeBell, (_e, event: BellEvent) => bridge.bell(event))

  // журнал очищен — слежение продолжается и сразу показывает текущее состояние
  ipcMain.handle(IPC.clearJournal, () => {
    journal.clear()
    watcher.journalCleared()
  })

  ipcMain.handle(IPC.open, (_e, what: OpenTarget) => {
    if (what === 'log') shell.showItemInFolder(paths.logFile)
    if (what === 'links') {
      links.ensure()
      void shell.openPath(links.file)
    }
  })
}
