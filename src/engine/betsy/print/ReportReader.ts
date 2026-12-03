/**
 * Отчёты Betsy о выделенных элементах: Print → «Reinforcement order» / «Production order» открывает окно с таблицей;
 * строки читаются по ячейкам («<колонка> row <номер>», `REPORT_CELL`), таблица листается «Page Down», пока не
 * кончится; окно закрывается и при ошибке.
 */
import { message } from '@/shared/messages'
import type { BetsyReportKind } from './BetsyDesk'
import { fail, overlaps, sized, type BetsyScreen, type Page } from './BetsyScreen'
import { BUTTONS, PAGES, REPORT_CELL, REPORTS, WAIT, type ReportSpec } from './BetsySpec'
import type { PrintMenu } from './PrintMenu'
import type { ReportRow } from './SelectionChecks'
import type { UiElement } from './windows/WinDriver'

/** Ячейка таблицы на экране — больше стольких пикселей (как `visible` у `WinDriver`). */
const VISIBLE_PX = 2

/** Строки отчёта по номеру: колонка → значение. */
type Rows = Map<number, Record<string, string>>

/** Отчёты Betsy. */
export class ReportReader {
  private readonly screen: BetsyScreen
  private readonly menu: PrintMenu

  constructor(screen: BetsyScreen, menu: PrintMenu) {
    this.screen = screen
    this.menu = menu
  }

  /**
   * Строки отчёта Betsy о выделенных элементах — по порядку номеров.
   * @throws {MessageError} Пункта меню нет, окно не открылось или в нём нет строк.
   */
  async read(kind: BetsyReportKind): Promise<ReportRow[]> {
    const { screen } = this
    const spec = REPORTS[kind]
    await this.menu.openPrint()
    const item = await screen.waitElement('MenuItem', { name: spec.menu }, WAIT.reportItem)
    if (!item) throw fail(message('betsyPrint.noMenuItem', { item: spec.menu }))
    await screen.click(item, spec.menu)
    const win = await screen.findWindow((w) => w.h !== screen.window.h && w.title.endsWith(spec.title), WAIT.reportWindow)
    if (!win) throw fail(message('betsyPrint.reportNotOpened', { report: spec.title }))
    screen.log.detail(`окно: ${win.title}`)
    const root = await screen.driver.root(win.h)
    if (root === null) throw fail(message('betsyPrint.reportNotOpened', { report: spec.title }))
    const rows: Rows = new Map()
    try {
      await this.readPages(root, spec, rows)
    } finally {
      await screen.closeWindow(win, spec.title)
    }
    const out = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row)
    for (const row of out) screen.log.detail(`строка: ${Object.entries(row).map(([k, v]) => `${k}=${v}`).join(' | ')}`)
    return out
  }

  /** Таблица окна отчёта: по AutomationId (`ReportSpec.grid`), иначе первая. */
  private async table(root: number, spec: ReportSpec): Promise<UiElement | null> {
    const tables = await this.screen.driver.find(root, { type: 'Table' })
    return (spec.grid ? tables.find((t) => t.aid === spec.grid) : undefined) ?? tables[0] ?? null
  }

  /**
   * Все строки таблицы отчёта — в `rows`: первая страница (ждём, пока появятся строки), затем «Page Down», пока
   * таблица листается.
   * @throws {MessageError} Строк нет за `WAIT.reportRows`; Betsy не перелистнул.
   */
  private async readPages(root: number, spec: ReportSpec, rows: Rows): Promise<void> {
    const { screen } = this
    const first = await screen.until(async () => {
      const table = await this.table(root, spec)
      const page = table && (await this.grab(table, rows))
      return table && page?.value ? { table, page } : null
    }, WAIT.reportRows)
    if (!first) throw fail(message('betsyPrint.reportEmpty', { report: spec.title }))
    const { table } = first
    let { page } = first
    for (let k = 0; k < PAGES.report; k++) {
      const now = await screen.scroll(table, BUTTONS.pageDown, spec.title, page.key, () => this.grab(table, rows))
      if (!now) break
      page = now
    }
  }

  /**
   * Видимые ячейки таблицы — в `rows` (строка — по номеру «… row 12»; прочитанное прежде дополняется).
   * @returns Ключ видимого — номера строк на экране и сколько строк прочитано; значение — сколько прочитано.
   */
  private async grab(table: UiElement, rows: Rows): Promise<Page<number>> {
    const visible = new Set<number>()
    for (const cell of await this.screen.driver.find(table.id, { type: 'DataItem', values: true })) {
      const m = REPORT_CELL.exec(cell.name)
      if (!m) continue
      const n = Number(m[2])
      const value = cell.value ?? ''
      const row = rows.get(n) ?? {}
      row[m[1]!] = value === cell.name ? '' : value
      rows.set(n, row)
      if (sized(cell.rect, VISIBLE_PX) && overlaps(cell.rect, table.rect)) visible.add(n)
    }
    return { key: `${[...visible].sort((a, b) => a - b).join(',')}|${rows.size}`, value: rows.size }
  }
}
