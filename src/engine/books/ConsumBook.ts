/**
 * Consum (лист «Decont Lunar»): элементы, расход по кодам материала, ID, проекты, месяц и служебная колонка ID.
 *
 *   - колонка ELEMENT — по шапке в строках 7–9 (вставленная оператором колонка сдвигает всё);
 *   - расход — колонки AK…AZ: код в строке 9, Ø в строке 7 (объединение тянется вправо), форма в строке 8;
 *   - элементы — со строки 10 (`DATA_START_ROW`);
 *   - проекты — объединённые ячейки колонки A (все строки скрыты — пустой слот, не используется);
 *   - месяц — надпись «LUNA <МЕСЯЦ> <ГОД>» в строках 1–8: «Consum_nov» продолжает «Consum_okt» (см. `Ownership`);
 *   - колонка «ID sync» — по шапке в строках 1–9 (см. `IdColumn`); пишет её `ConsumIdPatcher`.
 *
 * Номера строк и колонок — при ELEMENT в колонке C; вставленная левее колонка сдвигает колонки на `shift`.
 *
 * РИСК: форма — по тексту строки 8: «bob» → Bobina, всё остальное → Bara (опечатка в шапке незаметно меняет форму).
 * РИСК: у формул берётся результат, сохранённый в файле: файл без посчитанных значений даст пустой расход.
 */
import fs from 'node:fs'
import ExcelJS from 'exceljs'
import { CONSUM_SHEET } from '@/shared/books'
import { message, MessageError, type MessageParam } from '@/shared/messages'
import { cellText, cellValue, columnLetters, decodeRange, solidFill, type MergeRange, type Scalar } from '../Cells'
import { parseHeatForm, type HeatForm } from '../planning/HeatForm'
import { ELEMENT_ID } from './ElementId'

/** Лист Consum с расходом (`shared/books`: его же проверяет главный процесс). */
export { CONSUM_SHEET }

/** Строки шапки таблицы: Ø (объединение тянется вправо), форма, код материала; ELEMENT ищется в строках `dia`…`code`. */
export const HEADER_ROWS = { dia: 7, form: 8, code: 9 } as const

/** Первая строка элементов (под шапкой). */
export const DATA_START_ROW = 10

/** Колонка ELEMENT, от которой отсчитаны остальные (C); правее неё — Buc. */
const ELEMENT_COLUMN = 3

/** Сколько колонок слева просматривается в поисках ELEMENT. */
const ELEMENT_SCAN_COLUMNS = 12

/** Колонки расхода AK…AZ (при ELEMENT в C). */
const NEED_COLUMNS = { first: 37, last: 52 } as const

/** Прежнее место колонки ID — DV, в конце таблицы (при ELEMENT в C). */
export const OLD_ID_COLUMN = 126

/** Сколько колонок просматривается в поисках шапки колонки ID. */
const ID_SCAN_COLUMNS = 140

/** Шапка колонки ID. */
export const ID_HEADER_TITLE = 'ID sync'

/** Объединение шапки колонки ID, если нет ни образца, ни своего объединения: строки 6–8. */
export const ID_HEADER_ROWS = { top: 6, bottom: 8 } as const

/** Колонка расхода: код материала, Ø, форма. */
export interface NeedColumn {
  c: number
  code: string
  dia: number | null
  form: HeatForm
}

/** Расход элемента по одному коду. */
export interface Need extends NeedColumn {
  kg: number
  exact: number
}

/** Элемент Consum с расходом. */
export interface ConsumItem {
  row: number
  /** Проект, как в Consum. */
  rawProject: string | null
  /** Проект программы (после сопоставления); `null` — строка вне проектов. */
  project: string | null
  name: string
  /** ID из колонки ID или пусто. */
  id: string
  /** Текст в колонке ID, который не похож на ID. */
  badId: string
  /** Количество, штук (колонка справа от ELEMENT). */
  buc: Scalar
  need: Need[]
}

/** Проект из колонки A. */
export interface ConsumProject {
  name: string
  visible: boolean
  /** Строк с расходом. */
  rows: number
}

/** Месяц Consum. */
export interface Period {
  /** «2026-09» или пусто. */
  key: string
  /** «LUNA SEPTEMBRIE 2026» или пусто. */
  label: string
}

/** Как оформить колонку ID (передаётся в `ConsumIdPatcher`). */
export interface IdColumnLook {
  /** Строки таблицы (в колонке B номер) — все в рамке. */
  fillRows: number[]
  /** Объединение шапки: строки `mergeTop`…`mergeBottom`. */
  mergeTop: number
  mergeBottom: number
  /** Строки под шапкой до таблицы — как у образца. */
  below: number[]
  /** Прежние объединения шапки другой высоты — снять. */
  oldMerges: string[]
  /** Колонка-образец (TOTAL/ELEMENT) или 0. */
  donor: number
}

/**
 * Колонка «ID sync». Ищется по шапке («ID sync», потом «ID»); если её нет — создаётся в прежнем месте в конце
 * таблицы. Шапка повторяет шапку «TOTAL/ELEMENT» слева (те же строки объединения и стиль), строки под шапкой до
 * таблицы — как у образца, пустые. Колонка скрыта: служебные данные оператору не нужны.
 * `stale` — оформление не совпадает с нужным: Consum переписывается, даже если новых ID нет.
 */
export interface IdColumn {
  col: number
  /** Шапка найдена (иначе её нужно вписать). */
  hasHeader: boolean
  look: IdColumnLook
  stale: boolean
  /** Параметры строки журнала `tech.idColumn`: где колонка и по какому образцу. */
  describe: Record<string, MessageParam>
}

/** Цвет шапки «ID sync», если образца нет. */
export const ID_HEADER_RED = 'FFE8392B'

/** Названия месяцев (румынские и частые варианты написания). */
const MONTHS: Record<string, number> = {
  IANUARIE: 1, IANUARI: 1, FEBRUARIE: 2, FEBRUARI: 2, MARTIE: 3, APRILIE: 4, APRELIE: 4, MAI: 5, MAY: 5, IUNIE: 6, IULIE: 7,
  AUGUST: 8, SEPTEMBRIE: 9, OCTOMBRIE: 10, NOIEMBRIE: 11, NOEMBRIE: 11, DECEMBRIE: 12,
}

/** Сопоставляет название проекта из Consum с проектом программы. */
export type ProjectResolver = (raw: string) => string | null

/** Прочитанный Consum. */
export class ConsumBook {
  /** Элементы с расходом. */
  readonly items: ConsumItem[]
  /** Все строки с названием элемента (в т.ч. без расхода). */
  readonly allRows: Array<{ rawProject: string | null; name: string; id: string }>
  readonly projects: ConsumProject[]
  readonly idColumn: IdColumn
  readonly period: Period
  /** Время и размер файла при чтении: если изменился до записи ID — ID пишутся в следующий раз. */
  readonly snapshot: { mtimeMs: number; size: number }

  private constructor(data: Pick<ConsumBook, 'items' | 'allRows' | 'projects' | 'idColumn' | 'period' | 'snapshot'>) {
    this.items = data.items
    this.allRows = data.allRows
    this.projects = data.projects
    this.idColumn = data.idColumn
    this.period = data.period
    this.snapshot = data.snapshot
  }

  /**
   * Читает Consum.
   * @throws {MessageError} В книге нет листа «Decont Lunar».
   */
  static async read(file: string, resolveProject: ProjectResolver): Promise<ConsumBook> {
    const st = fs.statSync(file)
    const snapshot = { mtimeMs: st.mtimeMs, size: st.size }
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const ws = wb.getWorksheet(CONSUM_SHEET)
    if (!ws) throw new MessageError(message('error.noConsumSheet', { sheet: CONSUM_SHEET }))

    let nameCol = ELEMENT_COLUMN
    let seen = false
    for (let r = HEADER_ROWS.dia; r <= HEADER_ROWS.code && !seen; r++) {
      for (let c = 1; c <= ELEMENT_SCAN_COLUMNS; c++) if (/^element$/i.test(cellText(ws.getCell(r, c)))) { nameCol = c; seen = true; break }
    }
    const shift = nameCol - ELEMENT_COLUMN
    const idColumn = ConsumBook.detectIdColumn(ws, shift)

    const cols: NeedColumn[] = []
    let dia: number | null = null
    for (let c = NEED_COLUMNS.first + shift; c <= NEED_COLUMNS.last + shift; c++) {
      const d = cellText(ws.getCell(HEADER_ROWS.dia, c))
      if (d) dia = Number(d.replace(/\D/g, ''))
      const code = cellValue(ws.getCell(HEADER_ROWS.code, c))
      if (!code) continue
      // всё, что не «bob…», — пруток (см. РИСК в описании модуля)
      const form = parseHeatForm(cellText(ws.getCell(HEADER_ROWS.form, c)), 'contains') ?? 'Bara'
      cols.push({ c, code: String(code), dia, form })
    }

    const proj: Array<{ name: string; from: number; to: number; visible: boolean }> = []
    for (const m of ws.model.merges ?? []) {
      const mm = m.match(/^A(\d+):A(\d+)$/)
      if (!mm) continue
      const name = cellText(ws.getCell(Number(mm[1]), 1))
      if (!name) continue
      const from = Number(mm[1])
      const to = Number(mm[2])
      let visible = false
      for (let r = from; r <= to && !visible; r++) visible = !ws.getRow(r).hidden
      proj.push({ name, from, to, visible })
    }
    const rawProjectOf = (r: number) => proj.find((p) => r >= p.from && r <= p.to)?.name ?? null

    const items: ConsumItem[] = []
    const allRows: ConsumBook['allRows'] = []
    for (let r = DATA_START_ROW; r <= ws.rowCount; r++) {
      const name = cellText(ws.getCell(r, nameCol))
      if (!name || /^(total|pierderi)/i.test(name)) continue
      const need: Need[] = []
      for (const k of cols) {
        const v = cellValue(ws.getCell(r, k.c))
        if (typeof v === 'number' && Math.round(v) > 0) need.push({ ...k, kg: Math.round(v), exact: v })
      }
      const idText = cellText(ws.getCell(r, idColumn.col))
      const rawProject = rawProjectOf(r)
      allRows.push({ rawProject, name, id: ELEMENT_ID.test(idText) ? idText : '' })
      if (!need.length) continue
      const project = rawProject ? resolveProject(rawProject) ?? rawProject : null
      items.push({
        row: r,
        rawProject,
        project,
        name,
        id: ELEMENT_ID.test(idText) ? idText : '',
        badId: idText && !ELEMENT_ID.test(idText) ? idText : '',
        buc: cellValue(ws.getCell(r, nameCol + 1)),
        need,
      })
    }
    const projects = proj.map((p) => ({ name: p.name, visible: p.visible, rows: items.filter((i) => i.rawProject === p.name).length }))
    return new ConsumBook({ items, allRows, projects, idColumn, period: ConsumBook.readPeriod(ws), snapshot })
  }

  /** Месяц по надписи «LUNA SEPTEMBRIE 2026» (строки 1–8, колонки 1–20). */
  private static readPeriod(ws: ExcelJS.Worksheet): Period {
    for (let r = 1; r <= 8; r++) {
      for (let c = 1; c <= 20; c++) {
        const m = cellText(ws.getCell(r, c)).match(/LUNA\s+([A-Za-z]+)\s+(\d{4})/i)
        const mo = m && MONTHS[m[1]!.toUpperCase()]
        if (mo) return { key: `${m[2]}-${String(mo).padStart(2, '0')}`, label: m[0].toUpperCase() }
      }
    }
    return { key: '', label: '' }
  }

  /** Находит колонку ID и её нужный вид. `shift` — на сколько сдвинуты колонки (оператор вставил свою). */
  private static detectIdColumn(ws: ExcelJS.Worksheet, shift: number): IdColumn {
    let col = 0
    let found = false
    for (const title of [/^id sync$/i, /^id( sync)?$/i]) {
      for (let c = 1; c <= ID_SCAN_COLUMNS && !found; c++) for (let r = 1; r < DATA_START_ROW; r++) if (title.test(cellText(ws.getCell(r, c)))) { found = true; col = c; break }
    }
    if (!found) col = OLD_ID_COLUMN + shift

    const merges: MergeRange[] = (ws.model.merges ?? []).map(decodeRange)
    const mergeAt = (r: number, c: number) => merges.find((x) => r >= x.r1 && r <= x.r2 && c >= x.c1 && c <= x.c2)
    const fillOf = (r: number, c: number) => solidFill(ws.getCell(r, c))

    // образец — колонка с шапкой «TOTAL/ELEMENT»; нет такой — ближайшая слева видимая колонка с заливкой шапки
    let dc = 0
    let dr = 0
    for (let c = col - 1; c >= Math.max(1, col - 80) && !dc; c--) {
      for (let r = 1; r <= 12; r++) {
        if (/total\s*\/?\s*element/i.test(cellText(ws.getCell(r, c)).replace(/\s+/g, ' '))) { dc = c; dr = r; break }
      }
    }
    for (let d = 1, seen = 0; d <= 80 && !dc && seen < 3; d++) {
      const c = col - d
      if (c < 1) break
      if (ws.getColumn(c).hidden) continue
      seen++
      for (const r of [7, 8, 6, 9]) if (fillOf(r, c)) { dc = c; dr = r; break }
    }
    const own = merges.filter((x) => x.c1 === col && x.c2 === col && x.r1 <= 14)
    let top = 0
    let bottom = 0
    if (dc) {
      const mg = mergeAt(dr, dc)
      if (mg) {
        top = mg.r1
        bottom = mg.r2
      } else {
        // без объединения: подряд залитые строки с текстом или пустые (до итога-числа)
        const headerCell = (r: number) => !!fillOf(r, dc) && typeof cellValue(ws.getCell(r, dc)) !== 'number'
        top = bottom = dr
        while (top > 1 && headerCell(top - 1)) top--
        while (bottom < 14 && headerCell(bottom + 1)) bottom++
      }
    } else {
      top = own[0]?.r1 ?? ID_HEADER_ROWS.top
      bottom = own[0]?.r2 ?? ID_HEADER_ROWS.bottom
    }
    if (bottom <= top) bottom = top + 1

    // строки таблицы — ниже шапки, где в B номер
    const fillRows: number[] = []
    for (let r = Math.max(DATA_START_ROW, bottom + 1); r <= ws.rowCount; r++) if (typeof cellValue(ws.getCell(r, 2)) === 'number') fillRows.push(r)
    const headerBottom = Math.max(bottom, (fillRows[0] ?? bottom + 1) - 1)
    const below: number[] = []
    for (let r = bottom + 1; r <= headerBottom; r++) below.push(r)
    const oldMerges = own.filter((x) => x.r1 !== top || x.r2 !== bottom).map((x) => x.ref)
    const needMerge = !own.some((x) => x.r1 === top && x.r2 === bottom)
    const belowBad = below.some((r) => cellText(ws.getCell(r, col)) !== '' || (!!dc && fillOf(r, col) !== fillOf(r, dc)))
    const stale = !ws.getColumn(col).hidden
      || fillRows.some((r) => !ws.getCell(r, col).border?.bottom?.style)
      || fillOf(top, col) !== (dc ? fillOf(top, dc) || ID_HEADER_RED : ID_HEADER_RED)
      || oldMerges.length > 0
      || needMerge
      || belowBad
    const describe = { col: columnLetters(col), donor: dc ? columnLetters(dc) : '—', top, bottom, below: below.length ? message('tech.idColumnBelow', { rows: below.join(',') }) : '' }
    return { col, hasHeader: found, look: { fillRows, mergeTop: top, mergeBottom: bottom, below, oldMerges, donor: dc }, stale, describe }
  }
}
