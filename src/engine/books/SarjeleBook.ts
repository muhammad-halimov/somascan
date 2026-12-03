/**
 * Sarjele: блоки элементов, расход по плавкам и реестр ID.
 *
 * Расход плавки — сумма KG этой плавки во всех блоках всех листов. Остатки нигде не хранятся: остаток =
 * поставлено (Probe) − расход (Sarjele), поэтому ручные правки Sarjele учитываются сами.
 *
 * Для каждого блока заодно проверяется, в порядке ли оформление (служебные колонки скрыты, левая линия
 * таблицы видна): если нет (`needsRestyle`) — при записи файл переоформляется, даже когда по данным менять нечего.
 *
 * Блок элемента — таблица под заголовком:
 *
 *     [ID]        | Название элемента (объединено на 4 колонки)       | дата
 *     Model ID    | Model  | ø  | Sarje  | Name  | KG
 *     11040001    | Bobina | 10 | 250001 | Producător     | 750
 *
 * «Model ID» — код материала из Consum, «Model» — форма плавки (Bara / Bobina). ID блока (`NI-0004`) стоит
 * слева от названия, над «Model ID». Колонка «Model ID» и ID — служебные: скрыты или невидимы (формат `;;;`).
 *
 * Старые блоки бывают в прежнем виде: без «Model ID» (код прямо в колонке Model) или с подписями
 * Bara/Bobina слева. При записи они приводятся к итоговому виду, если слева свободно.
 *
 * Здесь же — строение реестра ID (`REGISTRY_COLUMNS`) и его чтение и запись: читает `SarjeleBook`, пишет `SarjeleWriter`.
 *
 * РИСК: блок узнаётся по тексту шапки («Model», «ø» через одну, «KG» через четыре колонки). Переименованная
 * или сдвинутая шапка — блок не найден: элемент получит новый блок, а расход старого не учитывается в остатках.
 */
import ExcelJS from 'exceljs'
import { cellText, cellValue, emptyAt, hasAnyBorder, hasBorder, parseBlockDate, text, toNumber, type Scalar } from '../Cells'
import { heatGroupKey, parseHeatForm } from '../planning/HeatForm'
import { ELEMENT_ID } from './ElementId'
import type { ProbeHeats } from './ProbeBook'

// ── Строение блока ─────────────────────────────────────────────────────────

/** Скрытый лист реестра ID в Sarjele: ID → проект, элемент, лист, источник. */
export const REGISTRY_SHEET = 'sync-registry'

/** Формат «невидимый текст»: значение есть (видно в строке формул), на листе пусто. */
export const HIDDEN_FORMAT = ';;;'

/** Подпись колонки формы (и кода — в блоках прежнего вида). */
export const MODEL = 'Model'

/** Подпись служебной колонки кода материала слева от «Model». */
export const MODEL_ID = 'Model ID'

/** Шапка блока по порядку колонок: Model, ø, Sarje, Name, KG. */
export const BLOCK_HEADER = [MODEL, 'ø', 'Sarje', 'Name', 'KG'] as const

/** Сколько свободных строк под блоком считается (больше для доп. строк не нужно). */
const MAX_ROOM = 80

/** Сколько строк блока просматривается при проверке рамок. */
const MAX_BLOCK_ROWS = 60

/** Подпись формы плавки целиком: Bara / Bobina. */
const isFormWord = (x: string): boolean => parseHeatForm(x) !== null

/** Подпись в колонке Model, которую можно заменить формой плавки: пусто или Bara / Bobina. */
export const isFormLabel = (x: string): boolean => x === '' || isFormWord(x)

/** Шапка блока (с KG) в строке `r` начиная с колонки `c` («Model» или «Model ID» в `c`). */
export function isBlockHeaderAt(ws: ExcelJS.Worksheet, r: number, c: number): boolean {
  const head = cellValue(ws.getCell(r, c))
  if (head !== MODEL && head !== MODEL_ID) return false
  return BLOCK_HEADER.slice(1).every((h, i) => cellText(ws.getCell(r, c + 1 + i)) === h)
}

/** Шапка блока итогового вида: «Model» в `c`, дальше ø … KG (для оформления и скрытия). */
export function isModelHeaderAt(ws: ExcelJS.Worksheet, r: number, c: number): boolean {
  return r >= 2 && cellValue(ws.getCell(r, c)) === MODEL && cellText(ws.getCell(r, c + 1)) === BLOCK_HEADER[1] && cellText(ws.getCell(r, c + 4)) === BLOCK_HEADER[4]
}

/**
 * Вид блока по тому, что слева от него:
 *   - `final` — «Model ID | Model» уже есть;
 *   - `transitional` — слева подписи Bara/Bobina (прежний вид);
 *   - `migrate` — слева свободно, можно перейти к итоговому виду;
 *   - `plain` — слева занято чужим (или блок в колонке A), остаётся как есть.
 */
export type BlockState = 'final' | 'transitional' | 'migrate' | 'plain'

/** Вид блока и строки его данных. */
export interface BlockClass {
  state: BlockState
  dataRows: number[]
  /** В колонке Model уже стоят формы (Bara/Bobina). */
  formAtC?: boolean
}

/** Определяет вид блока с шапкой в строке `r`, колонке `c` (`head` — подпись шапки в `c`). */
export function classifyBlock(ws: ExcelJS.Worksheet, r: number, c: number, head: unknown): BlockClass {
  const dataRows: number[] = []
  for (let rr = r + 1; !emptyAt(ws, rr, c, 5); rr++) dataRows.push(rr)
  if (c < 2) return { state: 'plain', dataRows }
  const leftHdr = cellText(ws.getCell(r, c - 1))
  if (head === MODEL && leftHdr === MODEL_ID) return { state: 'final', dataRows }
  const lefts = dataRows.map((rr) => cellText(ws.getCell(rr, c - 1)))
  const formAtC = dataRows.some((rr) => isFormWord(cellText(ws.getCell(rr, c))))
  const t0 = cellText(ws.getCell(r - 1, c - 1))
  if (t0 && !ELEMENT_ID.test(t0)) return { state: 'plain', dataRows, formAtC }
  const onlyForms = lefts.every((x) => !x || isFormWord(x))
  if (head === MODEL_ID && leftHdr === MODEL && onlyForms) return { state: 'transitional', dataRows, formAtC }
  if (!leftHdr && lefts.every((x) => !x)) return { state: 'migrate', dataRows, formAtC }
  if (head === MODEL && !leftHdr && !formAtC && onlyForms && lefts.some(isFormWord)) return { state: 'transitional', dataRows, formAtC }
  return { state: 'plain', dataRows, formAtC }
}

/** Кэш `modelIdColumnOnly` на лист (пересчитывается для каждой открытой книги). */
const modelIdCache = new WeakMap<ExcelJS.Worksheet, Map<number, boolean>>()

/**
 * Можно ли скрыть колонку «Model ID» целиком: в ней нет ничего, кроме блоков (ID над шапкой, «Model ID», коды),
 * и рядом нет блоков старого вида.
 */
export function modelIdColumnOnly(ws: ExcelJS.Worksheet, col: number): boolean {
  let cache = modelIdCache.get(ws)
  if (!cache) modelIdCache.set(ws, (cache = new Map()))
  const known = cache.get(col)
  if (known !== undefined) return known
  const result = computeModelIdOnly(ws, col)
  cache.set(col, result)
  return result
}

/** Расчёт для `modelIdColumnOnly`. */
function computeModelIdOnly(ws: ExcelJS.Worksheet, col: number): boolean {
  // рядом блок старого вида
  for (let r = 1; r <= ws.rowCount; r++) if (cellText(ws.getCell(r, col + 1)) === MODEL && cellText(ws.getCell(r, col)) !== MODEL_ID) return false
  const ok = new Set<number>()
  for (let r = 1; r <= ws.rowCount; r++) {
    if (cellText(ws.getCell(r, col)) !== MODEL_ID || cellText(ws.getCell(r, col + 1)) !== MODEL) continue
    ok.add(r)
    if (r > 1) ok.add(r - 1)
    for (let rr = r + 1; rr <= ws.rowCount && !emptyAt(ws, rr, col, 6); rr++) ok.add(rr)
  }
  if (!ok.size) return false
  for (let r = 1; r <= ws.rowCount; r++) if (!ok.has(r) && cellValue(ws.getCell(r, col)) != null) return false
  return true
}

/** Строки блока от заголовка до последней строки данных: заголовок, шапка и строки, пока они не пусты. */
export function* blockRows(ws: ExcelJS.Worksheet, headerRow: number, col: number): Generator<number> {
  for (let rr = headerRow - 1; rr === headerRow - 1 || rr === headerRow || !emptyAt(ws, rr, col, 5); rr++) yield rr
}

// ── Чтение ──────────────────────────────────────────────────────────────────

/** Строка блока. */
export interface BlockRow {
  /** Номер строки на листе. */
  r: number
  /** Код материала (Model ID). */
  model: Scalar
  dia: Scalar
  sarja: string
  /** Производитель (Name). */
  name: string
  kg: number | null
  /** Форма плавки, как подписана в блоке. */
  label: string
}

/** Блок элемента. */
export interface Block {
  sheet: string
  title: string
  titleRow: number
  headerRow: number
  /** Колонка «Model». */
  col: number
  /** ID элемента (слева от названия или прежнее место справа). */
  id: string
  date: Date | null
  rows: BlockRow[]
  /** Вид блока при чтении (`classifyBlock`): `final` — слева «Model ID» (код), `plain` — остаётся как есть. */
  state: BlockState
  /** ID стоит слева от названия. */
  idLeft: boolean
  /** ID скрыт (формат `;;;`) или его нет. */
  idHidden: boolean
  /**
   * Оформление «уехало»: блок не в итоговом виде (или слева не оформлен), «Model ID» виден или его колонку нужно
   * скрыть / показать, левая линия таблицы не видна или в скрытой колонке остались рамки.
   */
  restyle: boolean
  /** Свободных строк под блоком (для доп. строк). */
  room: number
}

/** Запись реестра ID. */
export interface RegistryEntry {
  id: string
  project: string
  name: string
  sheet: string
  source: string
  period: string
}

/** Кто и когда списывал плавку (для правила «с последней использованной»). */
export interface HeatEvent {
  /** «Ø|форма» (`heatGroupKey`). */
  key: string
  sarja: string
  date: Date | null
  seq: number
}

/** Есть ли у ячейки скрытой колонки рамки, мешающие соседней линии. */
function hiddenColumnHasBorders(ws: ExcelJS.Worksheet, r: number, c: number): boolean {
  if (c <= 1 || !ws.getColumn(c - 1).hidden) return false
  for (let rr = r - 1; rr <= r + MAX_BLOCK_ROWS && (rr <= r || !emptyAt(ws, rr, c, 5)); rr++) if (hasAnyBorder(ws.getCell(rr, c - 1))) return true
  return false
}

/** Видна ли левая линия таблицы во всех строках блока. */
function leftEdgeMissing(ws: ExcelJS.Worksheet, r: number, c: number): boolean {
  let vc = c - 1
  while (vc >= 1 && ws.getColumn(vc).hidden) vc--
  for (let rr = r - 1; rr <= r + MAX_BLOCK_ROWS && (rr <= r || !emptyAt(ws, rr, c, 5)); rr++) {
    if (!hasBorder(ws.getCell(rr, c), 'left') || (vc >= 1 && vc < c - 1 && !hasBorder(ws.getCell(rr, vc), 'right'))) return true
  }
  return false
}

/** Колонку «Model ID» блока итогового вида в `c` нужно скрыть или показать. */
function modelIdHideStale(ws: ExcelJS.Worksheet, c: number): boolean {
  if (c === 2) return !!ws.getColumn(1).hidden || (modelIdColumnOnly(ws, 1) && ws.getColumn(1).width !== 2)
  return !!ws.getColumn(c - 1).hidden !== modelIdColumnOnly(ws, c - 1)
}

/**
 * Читает блок с шапкой в (`r`, `c`).
 * @param today Дата прогона: год даты блока без года (`parseBlockDate`).
 */
function readBlock(ws: ExcelJS.Worksheet, r: number, c: number, head: Scalar, used: Map<string, number>, events: HeatEvent[], seq: { n: number }, today: Date): Block {
  const idLeftText = c > 1 ? cellText(ws.getCell(r - 1, c - 1)) : ''
  const idLeft = ELEMENT_ID.test(idLeftText)
  // ID слева от названия; прежнее место (справа) читаем и переносим
  const idCell = idLeft ? ws.getCell(r - 1, c - 1) : ws.getCell(r - 1, c + 5)
  const idText = idLeft ? idLeftText : cellText(idCell)
  const cls = classifyBlock(ws, r, c, head)
  const final = cls.state === 'final'
  const date = parseBlockDate(cellValue(ws.getCell(r - 1, c + 4)), today)
  // слева от шапки (у итогового вида — «Model ID»; блок в колонке A итоговым не бывает)
  const headLeft = c > 1 ? ws.getCell(r, c - 1) : null
  const titleLeftOk = !!ws.getCell(r, c).border?.left?.style && !!ws.getCell(r - 1, c).border?.left?.style
  const leftStyled = !!headLeft && (!!headLeft.border?.bottom?.style || headLeft.numFmt === HIDDEN_FORMAT)
  const noLeft = leftEdgeMissing(ws, r, c) || hiddenColumnHasBorders(ws, r, c) || !ws.getCell(r, c).border?.left?.style || (r > 1 && !ws.getCell(r - 1, c).border?.left?.style)
  let modelIdVisible = final && (!titleLeftOk || headLeft!.numFmt !== HIDDEN_FORMAT || !!headLeft!.border?.right?.style || !!headLeft!.border?.bottom?.style)
  const modelIdHide = final && modelIdHideStale(ws, c)

  const rows: BlockRow[] = []
  for (let rr = r + 1; ; rr++) {
    const v = [0, 1, 2, 3, 4].map((i) => cellValue(ws.getCell(rr, c + i)))
    if (v.every((x) => x == null)) break
    const code = final ? cellValue(ws.getCell(rr, c - 1)) : v[0]!
    // форма: колонка Model, а в переходном виде — подпись слева
    const label = final || isFormWord(text(v[0])) ? text(v[0]) : cls.state === 'transitional' ? cellText(ws.getCell(rr, c - 1)) : ''
    if (final && code != null && (ws.getCell(rr, c - 1).numFmt !== HIDDEN_FORMAT || !!ws.getCell(rr, c - 1).border?.right?.style)) modelIdVisible = true
    const sarja = text(v[2])
    const kg = toNumber(v[4])
    rows.push({ r: rr, model: code, dia: v[1]!, sarja, name: text(v[3]), kg, label })
    if (sarja && kg) {
      used.set(sarja, (used.get(sarja) ?? 0) + kg)
      const form = parseHeatForm(label, 'contains')
      const dia = toNumber(v[1])
      if (form && dia) events.push({ key: heatGroupKey(dia, form), sarja, date, seq: seq.n++ })
    }
  }
  let room = 0
  while (room < MAX_ROOM && emptyAt(ws, r + 1 + rows.length + room, c, 5)) room++
  const layoutOk = cls.state === 'plain' || (final && leftStyled)
  return {
    sheet: ws.name,
    title: cellText(ws.getCell(r - 1, c)),
    titleRow: r - 1,
    headerRow: r,
    col: c,
    id: ELEMENT_ID.test(idText) ? idText : '',
    date,
    rows,
    state: cls.state,
    idLeft,
    idHidden: !ELEMENT_ID.test(idText) || idCell.numFmt === HIDDEN_FORMAT,
    restyle: (c > 1 && !layoutOk) || modelIdHide || modelIdVisible || noLeft,
    room,
  }
}

/** Подпись формы в строке блока не совпадает с формой её плавки в Probe (и её можно заменить). */
function labelStale(row: BlockRow, probe: ProbeHeats): boolean {
  const heat = row.sarja ? probe.heats.get(row.sarja) : undefined
  return !!heat && row.label !== heat.form && isFormLabel(row.label)
}

// ── Сверка блока ────────────────────────────────────────────────────────────

/** Строка блока при сверке: код, плавка, кг (уже числом); `r` — номер строки на листе, у новой строки нет. */
export interface ReconRow {
  r?: number
  model: unknown
  sarja: unknown
  kg: number
}

/** Снятие кг со строки блока (`PlanCut`). */
export interface ReconCut {
  row: { r: number }
  take: number
}

/** Прибавка к коду материала с одной плавки (строка плана). */
export interface ReconAdd {
  model: unknown
  sarja: unknown
  kg: number
}

/**
 * Строки блока после сверки с Consum: снятия уменьшают кг своих строк, прибавка ложится в строку того же кода
 * и плавки, а если такой нет — новой строкой (`newRow`) после последней строки того же кода; строки, где не
 * осталось кг, убираются. Одна и та же сверка у плана (хватит ли места под блоком) и у записи блока.
 */
export function reconcileRows<T extends ReconRow, A extends ReconAdd>(rows: readonly T[], cuts: readonly ReconCut[], adds: readonly A[], newRow: (add: A) => T): T[] {
  const out = rows.map((q) => ({ ...q }))
  for (const c of cuts) {
    const x = out.find((q) => q.r === c.row.r)
    if (x) x.kg -= c.take
  }
  for (const a of adds) {
    const same = out.find((q) => String(q.model) === String(a.model) && String(q.sarja) === String(a.sarja))
    if (same) same.kg += a.kg
    else {
      const idx = out.map((q) => String(q.model)).lastIndexOf(String(a.model))
      out.splice(idx < 0 ? out.length : idx + 1, 0, newRow(a))
    }
  }
  return out.filter((q) => q.kg > 0)
}

// ── Реестр ID ───────────────────────────────────────────────────────────────

/** Колонки реестра ID и их шапка (строка 1); записи — со строки 2. */
export const REGISTRY_COLUMNS = {
  id: { col: 1, title: 'id' },
  project: { col: 2, title: 'проект' },
  name: { col: 3, title: 'название в Consum' },
  sheet: { col: 4, title: 'лист Sarjele' },
  need: { col: 5, title: 'расход Consum (код → кг)' },
  updated: { col: 6, title: 'обновлено' },
  source: { col: 7, title: 'источник Consum' },
  period: { col: 8, title: 'период Consum' },
} as const

/** Поле записи реестра. */
type RegistryField = keyof typeof REGISTRY_COLUMNS

/** Ячейка поля реестра в строке `r`. */
const registryCell = (rg: ExcelJS.Worksheet, r: number, field: RegistryField): ExcelJS.Cell => rg.getCell(r, REGISTRY_COLUMNS[field].col)

/** Читает реестр ID (листа нет — пустой). */
export function readRegistry(rg: ExcelJS.Worksheet | undefined): Map<string, RegistryEntry> {
  const registry = new Map<string, RegistryEntry>()
  if (!rg) return registry
  for (let r = 2; r <= rg.rowCount; r++) {
    const get = (field: RegistryField) => cellText(registryCell(rg, r, field))
    const id = get('id')
    if (id) registry.set(id, { id, project: get('project'), name: get('name'), sheet: get('sheet'), source: get('source'), period: get('period') })
  }
  return registry
}

/** ID реестра — только колонка ID (у записываемой книги остальные ячейки не трогаются). */
export function readRegistryIds(rg: ExcelJS.Worksheet): Set<string> {
  const ids = new Set<string>()
  for (let r = 2; r <= rg.rowCount; r++) {
    const id = cellText(registryCell(rg, r, 'id'))
    if (id) ids.add(id)
  }
  return ids
}

/** Дописывает недостающие подписи шапки реестра (у листа прежних версий нет последних колонок). */
export function ensureRegistryHeader(rg: ExcelJS.Worksheet): void {
  for (const { col, title } of Object.values(REGISTRY_COLUMNS)) if (!cellText(rg.getCell(1, col))) rg.getCell(1, col).value = title
}

/** Что пишется в реестр по элементу. */
export interface RegistryWrite {
  id: string
  project: string | null
  name: string
  sheet: string
  /** Расход Consum: код → кг (JSON). */
  need: string
  /** Когда записано (ISO). */
  updated: string
  /** Текущий Consum. */
  source: string
  /** Месяц текущего Consum или пусто. */
  period: string
}

/**
 * Записывает элемент в реестр: в строку с этим ID (последнюю такую) или новой строкой в конце. Месяц обновляется,
 * если известен; источник ставится, если пуст, а чужой меняется на текущий Consum, только если
 * `takeOver(источник, месяц)` — запись перешла к нему (см. `Ownership`).
 * @returns Прежний источник, если запись перешла к текущему Consum; иначе пусто.
 */
export function upsertRegistry(rg: ExcelJS.Worksheet, w: RegistryWrite, takeOver: (source: string, period: string) => boolean): string {
  let row: number | null = null
  for (let r = 2; r <= rg.rowCount; r++) if (cellText(registryCell(rg, r, 'id')) === w.id) row = r
  const target = row ?? rg.rowCount + 1
  for (const field of ['id', 'project', 'name', 'sheet', 'need', 'updated'] as const) registryCell(rg, target, field).value = w[field]
  const source = cellText(registryCell(rg, target, 'source'))
  const period = cellText(registryCell(rg, target, 'period'))
  if (w.period) registryCell(rg, target, 'period').value = w.period
  if (!source) registryCell(rg, target, 'source').value = w.source
  else if (source !== w.source && takeOver(source, period)) {
    registryCell(rg, target, 'source').value = w.source
    return source
  }
  return ''
}

// ── Запасные листы ──────────────────────────────────────────────────────────

/** Имена запасных листов («1», «new», «шаблон», «liber»…). */
const SPARE_SHEET_NAME = /^(\d+|new|new sheet|template|free|spare|шаблон|новый|свободн\S*|пуст\S*|rezerva|liber)$/i

/**
 * Имя запасного листа Sarjele: пустой такой лист берётся под новый проект (`SarjeleWriter`), и он не считается
 * похожим на проект по названию (`ProjectCatalog`).
 */
export const isSpareSheetName = (name: string): boolean => SPARE_SHEET_NAME.test(name.trim())

// ── Книга ───────────────────────────────────────────────────────────────────

/** Прочитанный Sarjele. */
export class SarjeleBook {
  readonly blocks: Block[]
  /** Расход по плавкам: плавка → кг. */
  readonly used: ReadonlyMap<string, number>
  /** Кто и когда списывал плавки. */
  readonly events: HeatEvent[]
  readonly registry: Map<string, RegistryEntry>
  /** Видимость листа реестра. */
  readonly registryState: string
  readonly sheets: string[]

  private constructor(data: Pick<SarjeleBook, 'blocks' | 'used' | 'events' | 'registry' | 'registryState' | 'sheets'>) {
    this.blocks = data.blocks
    this.used = data.used
    this.events = data.events
    this.registry = data.registry
    this.registryState = data.registryState
    this.sheets = data.sheets
  }

  /**
   * Читает Sarjele.
   * @param today Дата прогона: от неё считается год дат блоков без года.
   */
  static async read(file: string, today = new Date()): Promise<SarjeleBook> {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const blocks: Block[] = []
    const used = new Map<string, number>()
    const events: HeatEvent[] = []
    const seq = { n: 0 }
    for (const ws of wb.worksheets) {
      ws.eachRow((row, r) => {
        row.eachCell((cell, c) => {
          if (isBlockHeaderAt(ws, r, c)) blocks.push(readBlock(ws, r, c, cellValue(cell), used, events, seq, today))
        })
      })
    }
    const rg = wb.getWorksheet(REGISTRY_SHEET)
    return new SarjeleBook({ blocks, used, events, registry: readRegistry(rg), registryState: rg?.state ?? '', sheets: wb.worksheets.map((w) => w.name) })
  }

  /**
   * Нужно ли переоформить книгу, даже если по данным менять нечего: оформление блока «уехало» (`Block.restyle`),
   * зарегистрированный ID виден, подпись формы не совпадает с плавкой или реестр спрятан глубже, чем нужно.
   */
  needsRestyle(probe: ProbeHeats): boolean {
    return this.registryState === 'veryHidden' || this.blocks.some((b) =>
      b.restyle
      || (!!b.id && this.registry.has(b.id) && !b.idHidden)
      || (b.col > 1 && b.state === 'final' && b.rows.some((x) => labelStale(x, probe))))
  }
}
