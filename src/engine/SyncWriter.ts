/**
 * Запись прогона в файлы и проверка после записи. Шаги — по методу на каждый:
 *
 *   1. `findOpen`  Открыт ли файл в редакторе? Sarjele или Probe открыты — запись откладывается целиком (они должны
 *                  меняться вместе; проверяются, если включено «Не писать в открытые файлы»); открыт Consum
 *                  (проверяется всегда) — откладываются только его ID.
 *   2. `lockFiles` Блокировки записываемых файлов (`<файл>.lock`). Sarjele или Probe пишет другой прогон — запись
 *                  откладывается целиком; Consum — откладываются его ID.
 *   3. `backup`    Бэкап под одной меткой (откат — `--restore <метка>`).
 *   4. `save`      Sarjele → Probe → Consum, каждый файл — через временный файл с проверкой и подменой (`SafeSave`).
 *   5. `check`     Файлы перечитываются и сравниваются с расчётом (расход по плавкам, ID у блоков и в реестре,
 *                  закраска плавок, ID в Consum). Расхождение не откатывает запись (бэкап есть), а попадает в журнал.
 *
 * Отложенная запись — не ошибка: движок завершается с кодом 3, и программа повторит прогон, когда файл закроют.
 *
 * РИСК: Consum проверяется на замок редактора и при выключенном «Не писать в открытые файлы» — его ID ждут, пока
 * Consum открыт.
 */
import fs from 'node:fs'
import ExcelJS from 'exceljs'
import { message, MessageError, type Message, type MessageCode } from '@/shared/messages'
import type { SummaryDeferred } from '@/shared/protocol'
import { CONSUM_SHEET, ConsumBook, ID_HEADER_TITLE } from './books/ConsumBook'
import { patchIds } from './books/ConsumIdPatcher'
import { ProbeBook } from './books/ProbeBook'
import { SarjeleBook } from './books/SarjeleBook'
import { SarjeleWriter } from './books/SarjeleWriter'
import { Backups, DEFER_CODES, deferral, WriteGuard, type BackupFile, type BusyStop, type OpenStop } from './FileGuard'
import type { ChangeSet, PlanResult } from './planning/Planner'
import type { RunReport } from './RunReport'
import { SafeSave } from './SafeSave'
import type { Workspace } from './Workspace'

/** Итог записи. */
export interface WriteOutcome {
  deferred: SummaryDeferred[]
  /** Расхождения проверки после записи (`null` — не проверялось). */
  problems: Message[] | null
  /** Хоть один файл записан. */
  wrote: boolean
  /** «время:размер» Consum после записи ID или `null`. */
  consumAfter: string | null
}

/** Что проверить после записи. */
interface VerifyInput {
  sarjele?: { used: ReadonlyMap<string, number>; ids: readonly string[] }
  probe?: { closed: ReadonlySet<string>; reopened: ReadonlySet<string> }
  consum?: { ids: ReadonlyMap<number, string> }
}

/**
 * Отложенная запись: `tables` — Sarjele или Probe (откладывается вся запись), `consumIds` — Consum (откладываются
 * только его ID, Sarjele и Probe пишутся).
 */
interface Deferral {
  kind: 'tables' | 'consumIds'
  entry: SummaryDeferred
  /** Предупреждение в журнал (у отсрочки всей записи). */
  warning: Message
}

/** Сколько расхождений проверки выводить в журнал. */
const MAX_PROBLEMS = 10
/** Допуск сравнения кг (расход в целых кг). */
const KG_TOLERANCE = 0.5
/** Заметки, которые в итоге окна уже есть в другом виде (ID, листы, открытые плавки). */
const TEXT_ONLY_NOTES = new Set<MessageCode>(['note.renamed', 'note.idMoved', 'note.linked', 'note.blockCreated', 'note.sheetCreated', 'note.heatReopened'])

/** Пишет изменения прогона. */
export class SyncWriter {
  private readonly ws: Workspace
  private readonly report: RunReport
  private readonly stamp: string
  /** Предупреждения и заметки записи: в журнал — после записи файлов (при отсрочке всей записи не выводятся). */
  private readonly warnings: Message[] = []
  private readonly notes: Message[] = []
  /** Отложенное — по порядку. */
  private readonly deferrals: Deferral[] = []

  constructor(ws: Workspace, report: RunReport, stamp: string) {
    this.ws = ws
    this.report = report
    this.stamp = stamp
  }

  /** Пишет изменения. */
  async write(result: PlanResult, changes: ChangeSet): Promise<WriteOutcome> {
    const out: WriteOutcome = { deferred: [], problems: null, wrote: false, consumAfter: null }
    // 1. открытые файлы
    this.findOpen(changes)
    if (this.tablesDeferred()) return this.deferAll(out)
    const guard = new WriteGuard((n) => this.notes.push(n))
    try {
      // 2. блокировки
      this.lockFiles(changes, guard)
      if (this.tablesDeferred()) return this.deferAll(out)
      // 3. бэкап
      this.backup(changes)
      // 4. запись
      const verify = await this.save(result, changes, out)
      for (const w of this.warnings) this.report.warning(w)
      for (const n of this.notes) this.report.note(n, !TEXT_ONLY_NOTES.has(n.code))
      // 5. проверка
      out.problems = await this.check(verify)
      out.deferred = this.deferrals.map((d) => d.entry)
      return out
    } finally {
      guard.release()
    }
  }

  /** Файлы таблиц, которые пишутся: Sarjele и Probe — если в них есть изменения. */
  private tables(changes: ChangeSet): string[] {
    const { options } = this.ws
    return [...(changes.sarjele ? [options.sarjele] : []), ...(changes.probe ? [options.probe] : [])]
  }

  /** Пишутся ли ID в Consum: есть изменения и запись не отложена. */
  private writesConsum(changes: ChangeSet): boolean {
    return changes.consum && !this.deferrals.some((d) => d.kind === 'consumIds')
  }

  /** Отложена ли вся запись (Sarjele или Probe). */
  private tablesDeferred(): boolean {
    return this.deferrals.some((d) => d.kind === 'tables')
  }

  /** Откладывает запись: файл открыт в редакторе или его пишет другой прогон. */
  private defer(kind: Deferral['kind'], stop: OpenStop | BusyStop): void {
    this.deferrals.push({ kind, ...deferral(stop, DEFER_CODES) })
  }

  /** Вся запись отложена: предупреждения об отсрочке Sarjele и Probe; итог — все отсрочки. */
  private deferAll(out: WriteOutcome): WriteOutcome {
    for (const d of this.deferrals) if (d.kind === 'tables') this.report.warning(d.warning, false)
    out.deferred = this.deferrals.map((d) => d.entry)
    return out
  }

  /** 1. Открытые в редакторе файлы (см. описание модуля). */
  private findOpen(changes: ChangeSet): void {
    const { options } = this.ws
    if (options.guardOpenFiles) {
      for (const file of this.tables(changes)) {
        const open = WriteGuard.open(file)
        if (open) this.defer('tables', open)
      }
      if (this.tablesDeferred()) return
    }
    const open = changes.consum ? WriteGuard.open(options.consum) : null
    if (open) {
      this.notes.push(message('note.consumIdsDeferred', { n: changes.consumIds.size }))
      this.defer('consumIds', open)
    }
  }

  /** 2. Блокировки: сначала Sarjele и Probe (заняты — вся запись отложена), затем Consum. */
  private lockFiles(changes: ChangeSet, guard: WriteGuard): void {
    for (const file of this.tables(changes)) {
      const busy = guard.lock(file)
      if (busy) this.defer('tables', busy)
    }
    if (this.tablesDeferred() || !this.writesConsum(changes)) return
    const busy = guard.lock(this.ws.options.consum)
    if (busy) {
      this.notes.push(message('note.consumNotUpdated', { reason: busy.reason }))
      this.defer('consumIds', busy)
    }
  }

  /** 3. Бэкап под меткой прогона: Sarjele и Probe, Consum — если в нём есть изменения (даже если его ID отложены). */
  private backup(changes: ChangeSet): void {
    const { options } = this.ws
    const backed: BackupFile[] = [{ file: options.sarjele, kind: 'sarjele' }, { file: options.probe, kind: 'probe' }, ...(changes.consum ? [{ file: options.consum, kind: 'consum' as const }] : [])]
    new Backups(options.backupDays).save(backed, this.stamp)
    this.report.backedUp(this.stamp, backed)
  }

  /** 4. Запись: Sarjele → Probe → ID в Consum. @returns Что проверить после записи. */
  private async save(result: PlanResult, changes: ChangeSet, out: WriteOutcome): Promise<VerifyInput> {
    const verify: VerifyInput = {}
    if (changes.sarjele) verify.sarjele = await this.saveSarjele(result, changes, out)
    if (changes.probe) verify.probe = await this.saveProbe(result, out)
    if (this.writesConsum(changes)) await this.writeConsumIds(changes.consumIds, verify, out)
    return verify
  }

  /** Блоки и реестр ID в Sarjele. */
  private async saveSarjele(result: PlanResult, changes: ChangeSet, out: WriteOutcome): Promise<VerifyInput['sarjele']> {
    const { options, consum } = this.ws
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(options.sarjele)
    const r = new SarjeleWriter(wb, this.ws.probe).apply({
      plan: changes.plan,
      acts: changes.acts,
      consumIds: changes.consumIds,
      catalog: this.ws.catalog,
      ownership: this.ws.ownership,
      source: this.ws.source,
      periodKey: consum.period.key,
    })
    this.warnings.push(...r.warnings)
    this.notes.push(...r.notes)
    await SafeSave.workbook(options.sarjele, wb)
    out.wrote = true
    const links = changes.acts.filter((a) => a.res.kind === 'migrate' || a.res.kind === 'new').length
    this.report.line()
    this.report.say('tech.sarjeleSaved', { blocks: changes.plan.length, links }, 'ok')
    return { used: result.allocator.used, ids: r.placedIds }
  }

  /** Закраска плавок в Probe. */
  private async saveProbe(result: PlanResult, out: WriteOutcome): Promise<VerifyInput['probe']> {
    const { options } = this.ws
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(options.probe)
    this.notes.push(...this.ws.probe.paint(wb, result.toClose, result.toReopen))
    await SafeSave.workbook(options.probe, wb)
    out.wrote = true
    this.report.say('tech.probeSaved', { closed: result.toClose.size, reopened: result.toReopen.size }, 'ok')
    return { closed: result.toClose, reopened: result.toReopen }
  }

  /** ID в колонку Consum (правкой XML, без пересохранения книги). */
  private async writeConsumIds(consumIds: Map<number, string>, verify: VerifyInput, out: WriteOutcome): Promise<void> {
    const { options, consum } = this.ws
    if (WriteGuard.changed(options.consum, consum.snapshot)) {
      this.notes.push(message('note.consumChanged'))
      return
    }
    try {
      const col = consum.idColumn
      const r = await patchIds(options.consum, { sheetName: CONSUM_SHEET, col: col.col, header: col.hasHeader ? null : { text: ID_HEADER_TITLE }, ids: consumIds, look: col.look })
      if (!r.buffer) return
      await SafeSave.bytes(options.consum, r.buffer)
      out.wrote = true
      const after = fs.statSync(options.consum)
      out.consumAfter = `${after.mtimeMs}:${after.size}`
      this.report.say('tech.consumIds', { n: r.written }, 'ok')
      if (r.skipped.length) this.warnings.push(message('warn.consumIdsSkipped', { rows: r.skipped.join(', ') }))
      const skipped = new Set(r.skipped)
      verify.consum = { ids: new Map([...consumIds].filter(([row]) => !skipped.has(row))) }
    } catch (e) {
      const reason = e instanceof MessageError ? e.msg : (e as NodeJS.ErrnoException).code || (e as Error).message
      this.notes.push(message('note.consumNotUpdated', { reason }))
    }
  }

  /** 5. Проверка после записи: расхождения — в журнал. @returns Расхождения (пусто — всё совпало). */
  private async check(verify: VerifyInput): Promise<Message[]> {
    const problems = await this.verify(verify)
    if (!problems.length) this.report.say('tech.verifyOk', undefined, 'ok')
    else {
      for (const p of problems.slice(0, MAX_PROBLEMS)) this.report.caution('tech.verifyProblem', { problem: p })
      if (problems.length > MAX_PROBLEMS) this.report.caution('tech.verifyMore', { n: problems.length - MAX_PROBLEMS })
    }
    return problems
  }

  /** Перечитывает записанные файлы. @returns Расхождения (пусто — всё совпало). */
  private async verify(input: VerifyInput): Promise<Message[]> {
    const { options } = this.ws
    const problems: Message[] = []
    if (input.sarjele) {
      const { used, ids } = input.sarjele
      const now = await SarjeleBook.read(options.sarjele)
      for (const heat of new Set([...used.keys(), ...now.used.keys()])) {
        const want = used.get(heat) ?? 0
        const got = now.used.get(heat) ?? 0
        if (Math.abs(want - got) > KG_TOLERANCE) problems.push(message('verify.kg', { heat, got, want }))
      }
      const blockIds = new Set(now.blocks.map((b) => b.id).filter(Boolean))
      for (const id of ids) {
        if (!blockIds.has(id)) problems.push(message('verify.idMissing', { id }))
        else if (!now.registry.has(id)) problems.push(message('verify.idUnregistered', { id }))
      }
    }
    if (input.probe) {
      const { closed, reopened } = input.probe
      const now = await ProbeBook.read(options.probe, { sheets: options.probeSheets, explicit: options.probeSheetsExplicit, year: options.year })
      for (const heat of closed) if (!now.heats.get(heat)?.closed) problems.push(message('verify.notPainted', { heat }))
      for (const heat of reopened) if (now.heats.get(heat)?.closed) problems.push(message('verify.notUnpainted', { heat }))
    }
    if (input.consum && input.consum.ids.size) {
      const now = await ConsumBook.read(options.consum, () => null)
      const byRow = new Map(now.items.map((it) => [it.row, it.id]))
      for (const [row, id] of input.consum.ids) if (byRow.get(row) !== id) problems.push(message('verify.consumId', { row, id }))
    }
    return problems
  }
}
