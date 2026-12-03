/**
 * Probe (журнал проб): плавки, сколько пришло, какие закрыты; закраска израсходованных плавок жёлтым.
 *
 * Читается лист текущего года (или листы из настроек). В январе, пока лист нового года пуст, добавляется
 * и прошлый год. Шапка и колонки — по тем же правилам, что у бирок с телефона (`findLabLayout` из `../lab`): текст
 * шапки без регистра и диакритики («Șarja», «Cantitate» / «Cantitatea»), данные — сразу под шапкой. Нужны колонки
 * Cantitatea, Sarja, Producator, Bobina и Bara. Плавка закрыта, если все её строки залиты жёлтым; закрашивается
 * та же колонка «Sarja», из которой плавка прочитана.
 * Скрытый лист `sync-journal` помнит, какие плавки закрасила сама программа: только их она может открыть обратно.
 *
 * РИСК: колонки находятся по словам шапки — переименованная шапка выключает лист (в журнале «не нашёл колонки»).
 */
import ExcelJS from 'exceljs'
import { message, type Message } from '@/shared/messages'
import { cellText, cellValue, hasFill, setStyle, toNumber } from '../Cells'
import { findCell } from '../lab/excelInternals'
import { findLabLayout, type LabColumnKind } from '../lab/labTableLayout'
import type { HeatForm } from '../planning/HeatForm'

/** Жёлтая заливка = плавка закрыта. */
export const YELLOW = 'FFFFFF00'
/** Скрытый лист Probe: какие плавки закрасила программа (у бирок с телефона свой лист — `lab/LabelWorkbook`). */
export const PAINT_JOURNAL_SHEET = 'sync-journal'

/** Плавка. */
export interface Heat {
  sarja: string
  producer: string
  dia: number
  form: HeatForm
  /** Пришло, кг (сумма строк). */
  supplied: number
  /** Где плавка в журнале. */
  rows: Array<{ sheet: string; row: number; yellow: boolean }>
  /** Все строки жёлтые. */
  closed: boolean
  /** Порядок появления в журнале. */
  order: number
}

/** Плавки и закрашенные программой (всё, что нужно для расчёта остатков). */
export interface ProbeHeats {
  heats: Map<string, Heat>
  /** Плавки, закрашенные программой. */
  journal: Set<string>
}

/** Какие листы читать. */
export interface ProbeSheetsOptions {
  sheets: string[]
  /** Листы заданы явно (иначе в январе добавляется прошлый год). */
  explicit: boolean
  year: number
}

/** Колонки листа, нужные для плавок. */
interface HeatColumns {
  qty: number
  sarja: number
  prod: number
  bob: number
  bar: number
  /** Первая строка данных. */
  dataStart: number
}

/** Нужные колонки журнала: поле `HeatColumns` → колонка `findLabLayout`. */
const NEEDED: ReadonlyArray<readonly [Exclude<keyof HeatColumns, 'dataStart'>, LabColumnKind]> = [
  ['qty', 'quantity'],
  ['sarja', 'heat'],
  ['prod', 'producer'],
  ['bob', 'coil'],
  ['bar', 'bar'],
]

/** Текст ячейки листа, не создавая ячеек (объединённая — текст главной ячейки). */
const readerOf = (ws: ExcelJS.Worksheet) => (r: number, c: number): string => {
  const cell = findCell(ws, r, c)
  return cell ? cellText(cell) : ''
}

/**
 * Колонки плавок по шапке листа.
 * @returns Колонки или описание того, что найдено (для предупреждения), если какой-то нет.
 */
function heatColumns(ws: ExcelJS.Worksheet): HeatColumns | { missing: string } {
  const layout = findLabLayout(readerOf(ws))
  const found = NEEDED.map(([key, kind]) => [key, layout?.known.get(kind) ?? null] as const)
  if (!layout || found.some(([, c]) => c === null)) return { missing: found.map(([key, c]) => `${key}=${c}`).join(' ') }
  return { ...(Object.fromEntries(found) as Omit<HeatColumns, 'dataStart'>), dataStart: layout.dataStart }
}

/** Прочитанный Probe. */
export class ProbeBook implements ProbeHeats {
  readonly heats: Map<string, Heat>
  readonly journal: Set<string>
  /** Листы, которые не удалось прочитать. */
  readonly warnings: Message[]
  /** Колонка «Sarja» каждого прочитанного листа — её и закрашивает `paint`. */
  private readonly sarjaColumns: ReadonlyMap<string, number>

  private constructor(heats: Map<string, Heat>, journal: Set<string>, warnings: Message[], sarjaColumns: ReadonlyMap<string, number>) {
    this.heats = heats
    this.journal = journal
    this.warnings = warnings
    this.sarjaColumns = sarjaColumns
  }

  /** Читает Probe. */
  static async read(file: string, options: ProbeSheetsOptions): Promise<ProbeBook> {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const heats = new Map<string, Heat>()
    const warnings: Message[] = []
    const sarjaColumns = new Map<string, number>()
    let order = 0
    const sheetNames = [...options.sheets]
    if (!options.explicit) {
      const cur = wb.getWorksheet(String(options.year))
      const filled = cur && cur.actualRowCount > 8
      if (!filled) sheetNames.push(String(options.year - 1)) // новый год ещё пуст
    }
    for (const name of sheetNames) {
      const ws = wb.getWorksheet(name)
      if (!ws) continue
      const cols = heatColumns(ws)
      if ('missing' in cols) {
        warnings.push(message('warn.probeColumns', { sheet: name, detail: cols.missing }))
        continue
      }
      sarjaColumns.set(name, cols.sarja)
      for (let r = cols.dataStart; r <= ws.rowCount; r++) {
        const sarja = cellText(ws.getCell(r, cols.sarja))
        if (!sarja) continue
        const qty = toNumber(cellValue(ws.getCell(r, cols.qty))) ?? 0
        const dBob = toNumber(cellValue(ws.getCell(r, cols.bob)))
        const dBar = toNumber(cellValue(ws.getCell(r, cols.bar)))
        const form: HeatForm | null = dBob ? 'Bobina' : dBar ? 'Bara' : null
        if (!form) continue
        const dia = (dBob || dBar)!
        let heat = heats.get(sarja)
        if (!heat) {
          heat = { sarja, producer: cellText(ws.getCell(r, cols.prod)), dia, form, supplied: 0, rows: [], closed: false, order: order++ }
          heats.set(sarja, heat)
        }
        heat.supplied += qty
        heat.rows.push({ sheet: name, row: r, yellow: hasFill(ws.getCell(r, cols.sarja), YELLOW) })
      }
    }
    for (const h of heats.values()) h.closed = h.rows.every((x) => x.yellow)
    const journal = new Set<string>()
    const jr = wb.getWorksheet(PAINT_JOURNAL_SHEET)
    if (jr) {
      for (let r = 2; r <= jr.rowCount; r++) {
        const v = cellText(jr.getCell(r, 2))
        if (v) journal.add(v)
      }
    }
    return new ProbeBook(heats, journal, warnings, sarjaColumns)
  }

  /**
   * Закрашивает израсходованные плавки жёлтым и снимает жёлтый с плавок, которые программа закрасила сама,
   * а у них снова есть остаток. Каждое действие отмечается в скрытом листе `sync-journal`.
   * @param wb Книга Probe (та же, что прочитана; сохраняет вызывающий).
   * @returns Заметки для журнала.
   */
  paint(wb: ExcelJS.Workbook, toClose: ReadonlySet<string>, toReopen: ReadonlySet<string>, now = new Date()): Message[] {
    const notes: Message[] = []
    let jr = wb.getWorksheet(PAINT_JOURNAL_SHEET)
    if (!jr) {
      jr = wb.addWorksheet(PAINT_JOURNAL_SHEET, { state: 'veryHidden' })
      jr.addRow(['время', 'плавка', 'строки'])
    }
    for (const sarja of toClose) {
      const heat = this.heats.get(sarja)!
      for (const x of heat.rows) setStyle(this.sarjaCell(wb, x), { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: YELLOW } } })
      jr.addRow([now.toISOString(), sarja, heat.rows.map((x) => `${x.sheet}!${x.row}`).join(',')])
    }
    for (const sarja of toReopen) {
      for (const x of this.heats.get(sarja)!.rows) setStyle(this.sarjaCell(wb, x), { fill: { type: 'pattern', pattern: 'none' } })
      for (let r = jr.rowCount; r >= 2; r--) if (cellText(jr.getCell(r, 2)) === sarja) jr.spliceRows(r, 1)
      notes.push(message('note.heatReopened', { heat: sarja }))
    }
    return notes
  }

  /** Ячейка «Sarja» строки плавки — в той колонке, из которой плавка прочитана. */
  private sarjaCell(wb: ExcelJS.Workbook, x: { sheet: string; row: number }): ExcelJS.Cell {
    return wb.getWorksheet(x.sheet)!.getCell(x.row, this.sarjaColumns.get(x.sheet)!)
  }
}
