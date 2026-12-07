/**
 * Таблица лаборатории («Evidenta rezultatelor incercarilor efectuate pe cuburile de proba din beton»): журнал
 * испытаний кубиков бетона, строка на элемент. Книга — .xlsx (ExcelJS) или .xls Excel 97–2003 (`XlsReader`): какая —
 * по первым байтам файла. Программа таблицу только читает — как есть: прочность, номер бюллетеня и дата результата
 * в одной ячейке:
 *
 *     Rc decofr.↵Nr.bul./↵Data | Rci transf.↵Nr.bul./↵Data | Rc transf.↵Nr.bul./↵Data | …
 *     33.3↵1158B/03.11.2026    |                           |                          |
 *                              | 42.5↵1160B/03.11.2026     | 42.5↵1160B/03.11.2026    |
 *
 * Лист и колонки находит `findHeader` (`LabHeader`) — так же, как проверка таблицы в «Хранилище».
 *
 * РИСК: ячейка с опечаткой («37..5», «18.08.02026», «020.10.2026») не разбирается — у этой строки результата нет.
 */
import ExcelJS from 'exceljs'
import { cellValue, columnLetters, type Scalar } from '../Cells'
import { calendarDate } from '../dates'
import type { RunReport } from '../RunReport'
import { isXls, readXls } from '../XlsReader'
import { findHeader, headRows, HEADER_ROWS, LAB_SOURCES, type LabHeader, type LabSource } from './LabHeader'

/** Лист таблицы: имя, последняя строка и значения ячеек (строка и колонка — с 1). */
export interface LabSheet {
  name: string
  rowCount: number
  value(row: number, column: number): Scalar
}

/** Где что в таблице: шапка и колонки (`LabHeader`), лист — сам лист книги. */
export type LabLayout = Omit<LabHeader, 'sheet'> & { sheet: LabSheet }

/** Ячейка результата: прочность, номер бюллетеня и дата — любой части может не быть. */
export interface ParsedResult {
  value: number | null
  bulletin: string | null
  date: Date | null
}

/**
 * Разбирает ячейку результата: «33.3↵1158B/03.11.2026» → 33.3, «1158B», 03.11.2026; «28↵13.01.2026» — без бюллетеня,
 * «31.9↵15B/» — без даты, число 33.3 — только прочность.
 * @returns `null`, если после разбора остался непонятный текст («37..5», «18.08.02026»).
 */
export function parseResult(raw: string): ParsedResult | null {
  let rest = raw.replace(/\\/g, '').trim()
  let value: number | null = null
  const vm = /^(\d+(?:[.,]\d+)?)(?=[\s/]|$)/.exec(rest)
  if (vm) {
    value = Number(vm[1]!.replace(',', '.'))
    rest = rest.slice(vm[0].length)
  }
  let date: Date | null = null
  const dm = /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})(?![\d.])/.exec(rest)
  if (dm) {
    date = calendarDate(dm[1]!, dm[2]!, dm[3]!)
    if (date) rest = rest.replace(dm[0], ' ')
  }
  let bulletin: string | null = null
  const bm = /(?<![\w.])(\d+)\s*([A-Za-z]+)(?![\w.])/.exec(rest)
  if (bm) {
    bulletin = `${bm[1]}${bm[2]}`
    rest = rest.replace(bm[0], ' ')
  }
  // между частями — только переносы, пробелы и косые черты
  if (rest.replace(/[\s/]+/g, '')) return null
  return { value, bulletin, date }
}

/** Лист ExcelJS. */
const excelSheet = (sheet: ExcelJS.Worksheet): LabSheet => ({
  name: sheet.name,
  rowCount: sheet.rowCount,
  value: (row, column) => cellValue(sheet.getCell(row, column)),
})

/** Значения первых `HEADER_ROWS` строк листа ExcelJS (для поиска шапки). */
function excelHead(sheet: ExcelJS.Worksheet): Map<number, Map<number, Scalar>> {
  const rows = new Map<number, Map<number, Scalar>>()
  for (let r = 1; r <= Math.min(HEADER_ROWS, sheet.rowCount); r++) {
    const cells = new Map<number, Scalar>()
    sheet.getRow(r).eachCell((cell, c) => cells.set(c, cellValue(cell)))
    rows.set(r, cells)
  }
  return rows
}

/** Таблица лаборатории. */
export class LaboratorBook {
  private readonly sheets: ReadonlyArray<{ sheet: LabSheet; head: () => Map<number, Map<number, Scalar>> }>

  private constructor(sheets: LaboratorBook['sheets']) {
    this.sheets = sheets
  }

  /**
   * Читает книгу из байтов: .xls (составной документ) — `readXls`, иначе .xlsx — ExcelJS.
   * @throws {MessageError} Книга .xls испорчена, под паролем или старше Excel 97.
   */
  static async open(bytes: Uint8Array): Promise<LaboratorBook> {
    if (isXls(bytes)) {
      return new LaboratorBook(readXls(bytes).map((x) => ({ sheet: { name: x.name, rowCount: x.rowCount, value: (r, c) => x.rows.get(r)?.get(c) ?? null }, head: () => x.rows })))
    }
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(bytes as unknown as ArrayBuffer)
    return new LaboratorBook(workbook.worksheets.map((ws) => ({ sheet: excelSheet(ws), head: () => excelHead(ws) })))
  }

  /**
   * Находит шапку и колонки (`findHeader`) по первым строкам листов.
   * @throws {MessageError} Шапки нет или таблица разделена прежней миграцией.
   */
  layout(): LabLayout {
    const header = findHeader(this.sheets.map(({ sheet, head }) => ({ name: sheet.name, rows: headRows(head()) })))
    return { ...header, sheet: this.sheets[header.sheet]!.sheet }
  }

  /** Колонка результата `source` (`layout[source]` есть в шапке); где она — в журнал. */
  static resultColumn(layout: LabLayout, source: LabSource, report: RunReport): number {
    const column = layout[source]
    report.say('tech.labHeader', { sheet: layout.sheet.name, row: layout.header, column: LAB_SOURCES[source], letter: columnLetters(column) })
    return column
  }
}
