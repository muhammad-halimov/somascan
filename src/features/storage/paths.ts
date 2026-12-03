/**
 * Пути на вкладке «Хранилище»: общая папка сетевого диска, примеры путей в подсказках полей (в общей папке или
 * в «Документах» этого компьютера) и очистка вставленного пути.
 */
import { MAC_VOLUMES, uncPath, type AppSettings, type SmbSettings, type StorageTarget } from '@/shared/settings'

/** Пример директории рапортов Betsy в подсказке пути. */
export const BETSY_DIR = 'Betsy'
/** Пример рапорта Betsy в подсказке пути. */
export const BETSY_REPORT = 'Betsy_report.docx'

/** Пример сервера в путях, пока он не задан. */
const EXAMPLE_HOST = 'server'
/** Пример общей папки в путях, пока она не задана. */
const EXAMPLE_SHARE = 'Atelier'

/** Папка примера, когда «Документы» неизвестны. */
const ELLIPSIS = '…'

/** Общая папка сетевого диска: `\\сервер\папка` в Windows, `/Volumes/папка` в macOS (туда её подключает система). */
export function sharePath(smb: Pick<SmbSettings, 'host' | 'share'>, windows: boolean): string {
  const example = { host: smb.host || EXAMPLE_HOST, share: smb.share || EXAMPLE_SHARE }
  return windows ? uncPath(example) : `${MAC_VOLUMES}/${example.share}`
}

/** Пример пути в подсказке поля: на сетевом диске — в общей папке, иначе — в «Документах» этого компьютера. */
export function examplePath(settings: AppSettings, target: StorageTarget, windows: boolean, documents: string, ...names: string[]): string {
  return [target === 'smb' ? sharePath(settings.smb, windows) : documents || ELLIPSIS, ...names].join(windows ? '\\' : '/')
}

/** Путь без кавычек (Finder и Проводник копируют путь в кавычках). */
export const cleanPath = (v: string): string => v.trim().replace(/^['"]|['"]$/g, '')
