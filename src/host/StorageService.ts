/**
 * Вкладка «Хранилище»: проверка таблиц и сетевой диск (`SmbShare`). Таблицы в Google Drive проверяет
 * `DriveService` (есть ли в папке), листы — эта же проверка по скачанной копии.
 *
 * Проверка: есть ли файл и совпадает ли его строение с тем, что программа из него читает и куда пишет:
 *   цех       — листы: «Decont Lunar» (`CONSUM_SHEET`) в Consum, лист года в Probe, листы проектов в Sarjele;
 *   качество  — таблица лаборатории (.xlsx или .xls): шапка с «Rc decofr.» и «Rc transf.» (прочность, «Nr.bul.»
 *               и «Data» — в одной ячейке, таблица не разделена прежней миграцией); директория, куда ложится фиша
 *               из Betsy (`checkBetsyDir`): есть ли и можно ли писать.
 * Листы читаются из `xl/workbook.xml`, шапка — из первых строк листов (`./workbookHead`, у .xls — `engine/XlsReader`),
 * без разбора всей книги: быстро даже для большого файла на сетевом диске. Файлы читаются асинхронно (`./files`): медленный сетевой диск
 * не останавливает программу; не ответил за `CHECK_TIMEOUT_MS` — проверка сообщает об этом.
 *
 * Таблицы на сетевом диске читаются средствами системы, как обычные файлы; перед работой программа подключает
 * общую папку сама, если таблицы на ней недоступны (`SyncService.readyToRead`).
 */
import fs from 'node:fs'
import { isReportName } from '@/engine/betsy/BetsyReport'
import { columnLetters } from '@/engine/Cells'
import { findHeader, HEADER_ROWS, LAB_SOURCES, type LabSource } from '@/engine/laborator/LabHeader'
import { CONSUM_SHEET } from '@/shared/books'
import { message, MessageError, type Message } from '@/shared/messages'
import type { CheckResult, ShareResult } from '@/shared/protocol'
import { activeFiles, deskFile, deskOfTable, isDeskTable, type FileKind } from '@/shared/settings'
import type { DriveService } from './drive/DriveService'
import { openInEditor, withTimeout } from './files'
import type { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'
import { SmbShare } from './SmbShare'
import { tableHead, visibleSheets } from './workbookHead'

/** Сколько ждать проверки таблицы или директории, мс: дольше — сетевой диск не отвечает. */
const CHECK_TIMEOUT_MS = 20_000

/** Итог проверки, которая не ответила вовремя. */
const timedOut = (): CheckResult => ({ ok: false, msg: message('check.timeout', { seconds: CHECK_TIMEOUT_MS / 1000 }) })

/** Проверка файлов и сетевой диск. */
export class StorageService {
  private readonly settings: SettingsStore
  private readonly drive: DriveService
  /** Сетевой диск. */
  readonly smb: SmbShare

  constructor(settings: SettingsStore, drive: DriveService, journal: Journal) {
    this.settings = settings
    this.drive = drive
    this.smb = new SmbShare(settings, journal)
  }

  /** Проверяет файл вида `kind` (по умолчанию — путь из настроек; у Google Drive — имя в папке). */
  check(kind: FileKind, fileArg?: string): Promise<CheckResult> {
    const settings = this.settings.getSnapshot()
    // таблица рабочего места с одной таблицей (лаборатории у качества) — только на этом компьютере или сетевом диске
    if (isDeskTable(kind)) return this.checkFile(kind, fileArg ?? deskFile(settings, deskOfTable(kind)))
    const file = fileArg ?? (kind === 'consum' ? '' : activeFiles(settings)[kind])
    if (this.drive.active()) return this.drive.check(kind, file, (k, local) => this.checkFile(k, local))
    return this.checkFile(kind, file)
  }

  /** Проверяет файл на этом компьютере (или на подключённом диске): есть ли, совпадает ли строение. */
  checkFile(kind: FileKind, file: string): Promise<CheckResult> {
    if (!file) return Promise.resolve({ ok: false, msg: message('check.noPath') })
    return withTimeout(this.readCheck(kind, file), CHECK_TIMEOUT_MS, timedOut)
  }

  /** Проверка файла: чтение листов (и шапки) и сверка с тем, что программа из него читает. */
  private async readCheck(kind: FileKind, file: string): Promise<CheckResult> {
    const settings = this.settings.getSnapshot()
    const st = await fs.promises.stat(file).catch(() => null)
    if (!st) return { ok: false, msg: message('check.notFound') }
    try {
      const bytes = await fs.promises.readFile(file)
      // таблица лаборатории (.xlsx или .xls): шапка — как её ищет движок
      if (kind === 'laborator') {
        const header = await StorageService.labHeader(bytes)
        if ('error' in header) return { ok: false, msg: header.error }
        return { ok: true, msg: message((await openInEditor(file)) ? 'check.labOkOpen' : 'check.labOk', { columns: header.columns, date: st.mtimeMs }) }
      }
      const sheets = await visibleSheets(bytes)
      if (kind === 'consum' && !sheets.includes(CONSUM_SHEET)) return { ok: false, msg: message('check.noConsumSheet', { sheet: CONSUM_SHEET }), sheets }
      if (kind === 'probe') {
        const year = new Date().getFullYear()
        if (!sheets.includes(String(year)) && !settings.sheet) return { ok: false, msg: message('check.noYearSheet', { year }), sheets }
      }
      if (kind === 'sarjele') {
        const missing = settings.projects.filter((p) => p.enabled !== false && p.sheet && !p.create && !sheets.includes(p.sheet)).map((p) => p.sheet)
        if (missing.length) return { ok: false, msg: message('check.noProjectSheets', { sheets: missing.join(', ') }), sheets }
      }
      const open = await openInEditor(file)
      return { ok: true, msg: message(open ? 'check.okOpen' : 'check.ok', { n: sheets.length, date: st.mtimeMs }), sheets }
    } catch (e) {
      return { ok: false, msg: message('check.unreadable', { error: (e as Error).message }) }
    }
  }

  /**
   * Шапка таблицы лаборатории (.xlsx или .xls, как её ищет движок): где результаты для фиши — «Rc decofr.»
   * и «Rc transf.» (прочность, «Nr.bul.» и «Data» — в одной ячейке).
   * @returns Строка шапки и колонки («Rc decofr. H · Rc transf. J») или почему таблица не подходит (нет шапки,
   *   разделена прежней миграцией, .xls не читается).
   */
  static async labHeader(bytes: Uint8Array): Promise<{ row: number; columns: string } | { error: Message }> {
    try {
      const header = findHeader(await tableHead(bytes, HEADER_ROWS))
      const sources = (Object.keys(LAB_SOURCES) as LabSource[]).filter((k) => header[k])
      const columns = sources.map((k) => `${LAB_SOURCES[k]} ${columnLetters(header[k])}`).join(' · ')
      return { row: header.header, columns }
    } catch (e) {
      if (e instanceof MessageError) return { error: e.msg }
      throw e
    }
  }

  /** Проверяет директорию, куда ложится фиша из Betsy: есть, это папка, можно писать; итог — сколько в ней рапортов. */
  checkBetsyDir(dir: string): Promise<CheckResult> {
    if (!dir) return Promise.resolve({ ok: false, msg: message('check.noPath') })
    return withTimeout(this.readBetsyDir(dir), CHECK_TIMEOUT_MS, timedOut)
  }

  /** Проверка директории фиш: есть, папка, пишется; сколько в ней рапортов. */
  private async readBetsyDir(dir: string): Promise<CheckResult> {
    const st = await fs.promises.stat(dir).catch(() => null)
    if (!st) return { ok: false, msg: message('betsy.notFound', { path: dir }) }
    if (!st.isDirectory()) return { ok: false, msg: message('check.betsyNotDir') }
    try {
      await fs.promises.access(dir, fs.constants.W_OK)
      const reports = (await fs.promises.readdir(dir)).filter(isReportName).length
      return { ok: true, msg: message('check.betsyDirOk', { n: reports }) }
    } catch (e) {
      return { ok: false, msg: message('check.betsyReadOnly', { error: (e as Error).message }) }
    }
  }

  /** Таблицы цеха на сетевом диске: выбран ли он местом хранения. */
  active(): boolean {
    return this.settings.getSnapshot().target === 'smb'
  }

  /** Подключает общую папку (итог — в журнал). */
  mount(): Promise<ShareResult> {
    return this.smb.mount()
  }
}
