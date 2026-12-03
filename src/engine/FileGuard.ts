/**
 * Защита файлов таблиц: блокировка записи, замки редакторов, защищённая запись, бэкапы. Только `fs` — модуль
 * использует и главный процесс (открыт ли файл, список бэкапов).
 *
 *   FileLock      папка `<файл>.lock`: два прогона (две программы с общим сетевым диском) не пишут один файл разом
 *   EditorLock    файл открыт в редакторе таблиц — писать нельзя, запись откладывается
 *   guardedWrite  запись по общему порядку: файл не открыт → блокировка → файл не менялся с чтения → запись
 *                 (`WriteGuard` — те же шаги по отдельности, для записи нескольких файлов с частичной отсрочкой)
 *   Backups       копии файлов в папке `backup` рядом с ними (у каждого рабочего места и вида таблицы — своя папка)
 *                 под одной меткой прогона, откат к метке
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { backupStamp, BEFORE_RESTORE, isBackupStamp } from '@/shared/backups'
import { message, MessageError, type Message, type MessageCode } from '@/shared/messages'
import { ENGINE_FLAG, type SummaryDeferred } from '@/shared/protocol'
import type { FileKind, TablelessDesk } from '@/shared/settings'

// ── Блокировка записи ───────────────────────────────────────────────────────

/**
 * Через сколько блокировка считается брошенной.
 * РИСК: срок считается по часам этого компьютера и времени папки на сервере; если часы расходятся больше чем
 * на этот срок, чужую свежую блокировку можно принять за брошенную (или наоборот).
 */
export const LOCK_STALE_MS = 10 * 60_000

/** Кто держит блокировку (`owner.json`). */
interface LockOwner {
  pid: number
  host: string
  at: number
}

/** Файл занят другим прогоном. */
export class FileBusyError extends MessageError {
  /** Файл, который не удалось заблокировать. */
  readonly file: string
  constructor(file: string, msg: Message) {
    super(msg)
    this.name = 'FileBusyError'
    this.file = file
  }
}

/** Жив ли процесс этого компьютера. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Блокировка одного файла: папка `<файл>.lock` (создаётся одной атомарной операцией `mkdir`) с `owner.json`.
 *
 * Если программу закрыли посреди записи, папка остаётся. Такая блокировка снимается сама, если её взял процесс
 * этого компьютера, которого больше нет, или ей больше `LOCK_STALE_MS`. У папок прежних версий без `owner.json`
 * срок считается по времени изменения папки.
 */
export class FileLock {
  /** Блокируемый файл. */
  readonly file: string
  /** Папка блокировки. */
  readonly dir: string
  /** Снятые брошенные блокировки (для журнала). */
  readonly notes: Message[] = []
  private held = false
  /** Текущее время (подменяется в проверках). */
  private readonly now: () => number

  constructor(file: string, now: () => number = Date.now) {
    this.file = file
    this.now = now
    this.dir = `${file}.lock`
  }

  /**
   * Берёт блокировку; брошенную — снимает и берёт заново.
   * @throws {FileBusyError} Файл записывает другой прогон.
   */
  acquire(): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(this.dir)
        const owner: LockOwner = { pid: process.pid, host: os.hostname(), at: this.now() }
        fs.writeFileSync(path.join(this.dir, 'owner.json'), JSON.stringify(owner))
        this.held = true
        return
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const stale = this.staleNote()
        if (!stale || attempt > 0) throw new FileBusyError(this.file, this.busyMessage())
        fs.rmSync(this.dir, { recursive: true, force: true })
        this.notes.push(stale)
      }
    }
  }

  /** Снимает блокировку (если брали). */
  release(): void {
    if (!this.held) return
    fs.rmSync(this.dir, { recursive: true, force: true })
    this.held = false
  }

  /** Выполняет `fn` под блокировкой. */
  async with<T>(fn: () => Promise<T>): Promise<T> {
    this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  /** Владелец из `owner.json` или `null`. */
  private readOwner(): LockOwner | null {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, 'owner.json'), 'utf8')) as Partial<LockOwner>
      return typeof raw.pid === 'number' && typeof raw.host === 'string' && typeof raw.at === 'number' ? (raw as LockOwner) : null
    } catch {
      return null
    }
  }

  /** Почему блокировка брошена (заметка для журнала), или `null`, если она живая. */
  private staleNote(): Message | null {
    const lock = path.basename(this.dir)
    const owner = this.readOwner()
    if (owner && owner.host === os.hostname() && !processAlive(owner.pid)) return message('lock.staleDead', { lock })
    let at = owner?.at
    if (at === undefined) {
      try {
        at = fs.statSync(this.dir).mtimeMs
      } catch {
        return message('lock.staleGone', { lock })
      }
    }
    return this.now() - at > LOCK_STALE_MS ? message('lock.staleOld', { lock, minutes: Math.round(LOCK_STALE_MS / 60_000) }) : null
  }

  /** Кто держит блокировку. */
  private busyMessage(): Message {
    const file = path.basename(this.file)
    const owner = this.readOwner()
    if (!owner) return message('lock.busyUnknown', { file })
    return owner.host === os.hostname() ? message('lock.busyHere', { file, time: owner.at }) : message('lock.busyHost', { file, host: owner.host, time: owner.at })
  }
}

// ── Замки редакторов ────────────────────────────────────────────────────────

/**
 * Файл-замок редактора рядом с открытым файлом: Excel — `~$<имя>` (у длинных имён иногда без первых двух букв),
 * LibreOffice и ONLYOFFICE — `.~lock.<имя>#`.
 *
 * Пока файл открыт, писать в него нельзя: редактор не перечитает изменения и покажет старую версию, а сохранение
 * из редактора затрёт записанное программой. Поэтому запись откладывается.
 *
 * РИСК: если редактор упал, замок может остаться и после закрытия файла — запись будет откладываться,
 * пока замок не удалят (путь к нему пишется в журнал) или пока не выключат «Не писать в открытые файлы».
 */
export class EditorLock {
  /** Путь к файлу-замку. */
  readonly lockFile: string

  private constructor(lockFile: string) {
    this.lockFile = lockFile
  }

  /** Где лежал бы замок редактора, если `file` открыт: LibreOffice и Excel (полное и укороченное имя). */
  static candidates(file: string): string[] {
    const dir = path.dirname(file)
    const name = path.basename(file)
    return [`.~lock.${name}#`, `~$${name}`, `~$${name.slice(2)}`].map((x) => path.join(dir, x))
  }

  /** Замок редактора рядом с `file` или `null` (файл не открыт). */
  static find(file: string): EditorLock | null {
    const found = EditorLock.candidates(file).find((x) => fs.existsSync(x))
    return found ? new EditorLock(found) : null
  }

  /** Открытые в редакторах файлы из списка. */
  static openFiles(files: readonly string[]): Array<{ file: string; lock: EditorLock }> {
    return files.flatMap((file) => {
      const lock = EditorLock.find(file)
      return lock ? [{ file, lock }] : []
    })
  }
}

// ── Защищённая запись ───────────────────────────────────────────────────────

/** Время изменения и размер файла, когда его прочитали: по ним видно, что файл сохранили во время прогона. */
export interface FileStamp {
  mtimeMs: number
  size: number
}

/** Файл открыт в редакторе. */
export interface OpenStop {
  kind: 'open'
  file: string
  /** Файл-замок редактора. */
  lockFile: string
}

/** Файл записывает другой прогон (`FileLock`). */
export interface BusyStop {
  kind: 'busy'
  file: string
  /** Кто держит блокировку. */
  reason: Message
}

/** Файл сохранили после того, как прогон его прочитал. */
export interface ChangedStop {
  kind: 'changed'
  file: string
}

/** Почему запись в файл не выполняется. */
export type WriteStop = OpenStop | BusyStop | ChangedStop

/**
 * Коды сообщений вызывающего по причинам: у `open` и `changed` параметр `{file}` (имя файла), у `busy` — `{reason}`
 * (кто держит блокировку).
 */
export type StopCodes<S extends WriteStop = WriteStop> = Record<S['kind'], MessageCode>

/** Сообщение о причине кодом вызывающего. */
export function stopMessage<S extends WriteStop>(stop: S, codes: StopCodes<S>): Message {
  const code = (codes as Record<WriteStop['kind'], MessageCode>)[stop.kind]
  const s: WriteStop = stop
  return s.kind === 'busy' ? message(code, { reason: s.reason }) : message(code, { file: path.basename(s.file) })
}

/** Сообщения отложенной записи (код 3): программа повторит прогон, когда файл освободится. */
export const DEFER_CODES = { open: 'warn.deferredOpen', busy: 'warn.deferredBusy' } as const satisfies StopCodes<OpenStop | BusyStop>

/** Сообщения разового действия без своих (создание листов, откат): действие не выполнено, его нужно повторить. */
export const FAIL_CODES = { open: 'error.fileOpen', busy: 'error.fileBusy', changed: 'error.fileChanged' } as const satisfies StopCodes

/**
 * Отложенная запись: строка итога (`SummaryDeferred`; у занятого файла причина — сама блокировка) и предупреждение
 * в журнал кодом вызывающего.
 */
export function deferral<S extends WriteStop>(stop: S, codes: StopCodes<S>): { entry: SummaryDeferred; warning: Message } {
  const warning = stopMessage(stop, codes)
  const s: WriteStop = stop
  const entry = { file: path.basename(s.file), reason: s.kind === 'busy' ? s.reason : warning, lockFile: s.kind === 'open' ? s.lockFile : null }
  return { entry, warning }
}

/**
 * Шаги защищённой записи по отдельности: открыт ли файл, изменился ли он, блокировки. Блокировки берутся по одной
 * (занятый файл — причина, а не ошибка) и снимаются все разом (`release`).
 */
export class WriteGuard {
  /** Куда идут заметки о снятых брошенных блокировках. */
  private readonly note: (m: Message) => void
  private readonly locks: FileLock[] = []

  constructor(note: (m: Message) => void) {
    this.note = note
  }

  /** Файл открыт в редакторе — причина; иначе `null`. */
  static open(file: string): OpenStop | null {
    const editor = EditorLock.find(file)
    return editor ? { kind: 'open', file, lockFile: editor.lockFile } : null
  }

  /** Файл сохранили после чтения (`before`) — причина; иначе `null`. */
  static changed(file: string, before: FileStamp): ChangedStop | null {
    const now = fs.statSync(file)
    return now.mtimeMs !== before.mtimeMs || now.size !== before.size ? { kind: 'changed', file } : null
  }

  /**
   * Берёт блокировку файла; снятые брошенные — в заметки.
   * @returns `null` — взята; иначе — причина (файл пишет другой прогон).
   */
  lock(file: string): BusyStop | null {
    const lock = new FileLock(file)
    try {
      lock.acquire()
    } catch (e) {
      if (e instanceof FileBusyError) return { kind: 'busy', file, reason: e.msg }
      throw e
    }
    this.locks.push(lock)
    for (const n of lock.notes) this.note(n)
    return null
  }

  /** Снимает все взятые блокировки. */
  release(): void {
    for (const lock of this.locks.splice(0)) lock.release()
  }
}

/** Файл защищённой записи. */
export interface GuardedFile {
  file: string
  /** Время и размер при чтении: файл сохранили после — запись не выполняется. Не задано — не проверяется. */
  before?: FileStamp
}

/** Как выполняется защищённая запись. */
export interface GuardOptions {
  /** Проверять, не открыты ли файлы в редакторе (`GUARD_OPEN_FILES`). */
  guardOpenFiles: boolean
  /** Куда идут заметки о снятых брошенных блокировках (журнал). */
  note: (m: Message) => void
}

/** Итог защищённой записи: что вернула запись или почему она не выполнена. */
export type Guarded<T> = { done: true; value: T } | { done: false; stop: WriteStop }

/**
 * Защищённая запись — общий порядок у всех записей движка:
 *   1. файлы открыты в редакторе (если `guardOpenFiles`) — запись не выполняется;
 *   2. блокировки (`FileLock`) по порядку; файл пишет другой прогон — запись не выполняется; снятые брошенные
 *      блокировки — в заметки;
 *   3. файл сохранили после чтения (`before`) — запись не выполняется;
 *   4. `write` (проверка, бэкап, `SafeSave`); блокировки снимаются в любом случае.
 * @returns Итог `write` или причина, по которой запись не выполнена: сообщение по ней выбирает вызывающий.
 */
export async function guardedWrite<T>(files: readonly GuardedFile[], options: GuardOptions, write: () => Promise<T>): Promise<Guarded<T>> {
  const stop = (s: WriteStop): Guarded<T> => ({ done: false, stop: s })
  if (options.guardOpenFiles) {
    for (const { file } of files) {
      const open = WriteGuard.open(file)
      if (open) return stop(open)
    }
  }
  const guard = new WriteGuard(options.note)
  try {
    for (const { file } of files) {
      const busy = guard.lock(file)
      if (busy) return stop(busy)
    }
    for (const { file, before } of files) {
      const changed = before ? WriteGuard.changed(file, before) : null
      if (changed) return stop(changed)
    }
    return { done: true, value: await write() }
  } finally {
    guard.release()
  }
}

/**
 * Защищённая запись разового действия (миграция, запись в рапорт, создание листов, откат): не откладывается, а не
 * выполняется — причина становится ошибкой прогона.
 * @throws {MessageError} Сообщение о причине кодом вызывающего (`codes`).
 */
export async function guardedWriteOrFail<T>(files: readonly GuardedFile[], options: GuardOptions, codes: StopCodes, write: () => Promise<T>): Promise<T> {
  const result = await guardedWrite(files, options, write)
  if (!result.done) throw new MessageError(stopMessage(result.stop, codes))
  return result.value
}

// ── Бэкапы ──────────────────────────────────────────────────────────────────

/** Миллисекунд в сутках. */
const DAY_MS = 864e5

/** Сколько последних меток показывать в списке копий. */
export const STAMPS_SHOWN = 30

/** Итог отката. */
export interface RestoreResult {
  /** Восстановленные файлы. */
  restored: string[]
  /** Метка, под которой сохранено состояние перед откатом. */
  savedAs: string
}

/**
 * Вид копируемого файла: таблица (у рабочих мест без таблиц копировать нечего) или документ Betsy — рапорт,
 * в который пишет лаборатория, или фиша контроля качества (`engine/betsy`).
 */
export type BackupKind = Exclude<FileKind, TablelessDesk> | 'betsy'

/** Файл для копии: путь и вид (по виду выбирается папка копий). */
export interface BackupFile {
  file: string
  kind: BackupKind
}

/** Флаги видов копий в команде отката: таблица лаборатории, рапорт Betsy; у таблиц цеха флага нет. */
const RESTORE_FLAGS: Partial<Record<BackupKind, string>> = { laborator: ENGINE_FLAG.laborator, betsy: ENGINE_FLAG.betsy }

/** Файлы копий как аргументы команды отката (для журнала): «"S.xlsx" "P.xlsx"», «--laborator "L.xlsx"». */
export const restoreArgs = (files: readonly BackupFile[]): string =>
  files.map(({ file, kind }) => [RESTORE_FLAGS[kind], `"${file}"`].filter(Boolean).join(' ')).join(' ')

/**
 * Папки копий внутри `backup` по видам файлов: таблицы — в ветке рабочего места, документы Betsy (рапорты
 * и фиши) — в своей папке, не вперемешку с таблицами (папка `backup` — рядом с самим файлом):
 *
 *     backup/
 *       Atelier/Consum, Atelier/Probe, Atelier/Sarjele
 *       Laborator/
 *       Betsy/
 */
export const BACKUP_FOLDERS: Record<BackupKind, readonly string[]> = {
  consum: ['Atelier', 'Consum'],
  probe: ['Atelier', 'Probe'],
  sarjele: ['Atelier', 'Sarjele'],
  laborator: ['Laborator'],
  betsy: ['Betsy'],
}

/**
 * Бэкапы: копия — `backup/<папка вида>/<метка>_<имя файла>` рядом с файлом (см. `BACKUP_FOLDERS`). Метка — время
 * прогона (`2026-10-19T14-02-11-123Z`). Все файлы прогона копируются с одной меткой и откатываются вместе. Копии
 * старше срока удаляются при следующем бэкапе. Копии прежних версий (общая папка `backups`) по-прежнему видны
 * в списке и годятся для отката.
 */
export class Backups {
  /** Имя папки бэкапов рядом с файлами. */
  static readonly FOLDER = 'backup'
  /** Общая папка бэкапов прежних версий. */
  static readonly LEGACY_FOLDER = 'backups'

  /** Сколько дней хранить копии. */
  private readonly retentionDays: number

  constructor(retentionDays: number) {
    this.retentionDays = retentionDays
  }

  /** Метка прогона из времени (`backupStamp`). */
  static stamp(at = new Date()): string {
    return backupStamp(at)
  }

  /** Метки бэкапов таблицы, новые сверху. */
  static stamps(table: BackupFile, limit = STAMPS_SHOWN): string[] {
    const read = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    return Backups.stampsOf([...read(Backups.dir(table)), ...Backups.legacyOf(table, read(Backups.legacyDir(table.file)))], limit)
  }

  /** Метки бэкапов по именам файлов в папке бэкапов, новые сверху. */
  static stampsOf(names: readonly string[], limit = STAMPS_SHOWN): string[] {
    return [...new Set(names.map((x) => x.split('_')[0]!))].filter(isBackupStamp).sort().reverse().slice(0, limit)
  }

  /** Копии этой таблицы среди имён общей папки прежних версий (там лежат копии всех таблиц). */
  static legacyOf(table: BackupFile, names: readonly string[]): string[] {
    const suffix = `_${path.basename(table.file)}`
    return names.filter((name) => name.endsWith(suffix))
  }

  /**
   * Таблицы, которые откатятся к `stamp`: обязательные и те из необязательных, у которых есть копия.
   * @param required Таблицы, без копий которых откат не выполняется (цех — Sarjele и Probe).
   * @param optional Таблицы, которые откатываются, если их копия есть (цех — Consum).
   * @throws {MessageError} Нет копий обязательных таблиц под этой меткой.
   */
  static restorable(stamp: string, required: readonly BackupFile[], optional: readonly BackupFile[] = []): BackupFile[] {
    if (!required.length || required.some((t) => !Backups.existing(t, stamp))) throw new MessageError(message('error.noCopies', { stamp }))
    return [...required, ...optional].filter((t) => t.file && Backups.existing(t, stamp))
  }

  /**
   * Возвращает файлы к состоянию `stamp` (`restorable`). Текущее состояние сначала сохраняется под меткой
   * `before-restore-…`. Блокировки берёт вызывающий.
   * @throws {MessageError} Нет копий обязательных таблиц под этой меткой.
   */
  static restore(stamp: string, required: readonly BackupFile[], optional: readonly BackupFile[] = [], at = new Date()): RestoreResult {
    const tables = Backups.restorable(stamp, required, optional)
    const savedAs = `${BEFORE_RESTORE}-${Backups.stamp(at)}`
    for (const table of tables) {
      const from = Backups.existing(table, stamp)!
      fs.mkdirSync(Backups.dir(table), { recursive: true })
      fs.copyFileSync(table.file, Backups.copy(table, savedAs))
      fs.copyFileSync(from, table.file)
    }
    return { restored: tables.map((t) => t.file), savedAs }
  }

  /** Делает копии таблиц под меткой и чистит просроченные. */
  save(tables: readonly BackupFile[], stamp: string, now = Date.now()): void {
    for (const table of tables) {
      const dir = Backups.dir(table)
      fs.mkdirSync(dir, { recursive: true })
      fs.copyFileSync(table.file, Backups.copy(table, stamp))
      // рядом с копиями могут быть папки (ветки других видов): их не трогаем
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isFile() && now - fs.statSync(p).mtimeMs > this.retentionDays * DAY_MS) fs.unlinkSync(p)
      }
    }
  }

  /** Папка бэкапов таблицы: `backup/<папка вида>` рядом с ней. */
  static dir(table: BackupFile): string {
    return path.join(path.dirname(table.file), Backups.FOLDER, ...BACKUP_FOLDERS[table.kind])
  }

  /** Общая папка бэкапов прежних версий рядом с файлом. */
  static legacyDir(file: string): string {
    return path.join(path.dirname(file), Backups.LEGACY_FOLDER)
  }

  /** Путь новой копии таблицы под меткой. */
  private static copy(table: BackupFile, stamp: string): string {
    return path.join(Backups.dir(table), `${stamp}_${path.basename(table.file)}`)
  }

  /** Копия таблицы под меткой (своя папка, иначе общая папка прежних версий) или `null`. */
  private static existing(table: BackupFile, stamp: string): string | null {
    const legacy = path.join(Backups.legacyDir(table.file), `${stamp}_${path.basename(table.file)}`)
    return [Backups.copy(table, stamp), legacy].find((p) => fs.existsSync(p)) ?? null
  }
}
