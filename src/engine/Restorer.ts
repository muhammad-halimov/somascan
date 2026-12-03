/**
 * Откат к бэкапу; без метки — список меток.
 *
 *   sync.mjs --restore [метка] <Sarjele.xlsx> <Probe.xlsx> [Consum.xlsx…]   (цех: Sarjele и Probe, Consum — если есть копия)
 *   sync.mjs --restore [метка] --laborator <таблица>                       (рабочее место с одной таблицей)
 *
 * Откат — защищённая запись всех откатываемых файлов (`guardedWrite`): файл открыт в редакторе или занят другим
 * прогоном — откат не выполняется (ошибка с причиной). Текущее состояние сохраняется под меткой «before-restore-…»
 * (`Backups.restore`).
 */
import { message } from '@/shared/messages'
import { ENGINE_EXIT } from '@/shared/protocol'
import { isTableDesk } from '@/shared/settings'
import type { EngineOptions } from './EngineOptions'
import { Backups, FAIL_CODES, guardedWriteOrFail, type BackupFile } from './FileGuard'
import type { RunReport } from './RunReport'

/** Параметры отката. */
export type RestorerOptions = Pick<EngineOptions, 'restore' | 'desk' | 'sarjele' | 'probe' | 'guardOpenFiles'>

/** Откат к бэкапу. */
export class Restorer {
  private readonly options: RestorerOptions
  private readonly report: RunReport

  constructor(options: RestorerOptions, report: RunReport) {
    this.options = options
    this.report = report
  }

  /** @returns Код выхода. */
  async run(): Promise<number> {
    const { restore, guardOpenFiles } = this.options
    const { report } = this
    const stamp = restore?.stamp ?? null
    const required = this.required()
    if (!stamp) {
      const stamps = Backups.stamps(required[0]!)
      report.say('tech.backupsTitle', { list: stamps.length ? '' : message('tech.none') })
      for (const s of stamps) report.line(`  ${s}`)
      return ENGINE_EXIT.ok
    }
    const optional: BackupFile[] = (restore?.consums ?? []).map((file) => ({ file, kind: 'consum' }))
    const files = Backups.restorable(stamp, required, optional).map(({ file }) => ({ file }))
    const r = await guardedWriteOrFail(files, { guardOpenFiles, note: (n) => report.note(n) }, FAIL_CODES, async () => Backups.restore(stamp, required, optional))
    report.summary.restored = { stamp, savedAs: r.savedAs }
    report.summary.wrote = true
    report.say('tech.restored', { stamp, savedAs: r.savedAs }, 'ok')
    return ENGINE_EXIT.ok
  }

  /**
   * Таблицы, без копий которых откат не выполняется: таблица рабочего места или Sarjele и Probe цеха. У рабочего
   * места без таблиц — ни одной (такой откат отклоняет проверка параметров).
   */
  private required(): BackupFile[] {
    const { desk, sarjele, probe } = this.options
    if (!desk) return [{ file: sarjele, kind: 'sarjele' }, { file: probe, kind: 'probe' }]
    return isTableDesk(desk.kind) ? [{ file: desk.file, kind: desk.kind }] : []
  }
}
