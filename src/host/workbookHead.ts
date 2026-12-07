/**
 * Листы книги и первые строки листов — без разбора всей книги: листы — из `xl/workbook.xml` (`visibleSheets`),
 * из XML листа берутся строки до `rows`, тексты — из общих строк книги (`xl/sharedStrings.xml`). Главному процессу
 * так хватает миллисекунд даже на большую таблицу (ExcelJS разбирал бы её целиком и останавливал окно). Таблица
 * лаборатории бывает и .xls (Excel 97–2003) — её первые строки читает `engine/XlsReader` (`tableHead`).
 *
 * Нужно проверке структуры таблицы на вкладке «Хранилище»: листы сверяются с тем, что читает программа, шапку
 * по первым строкам находит та же функция, что и у движка (`engine/laborator/LabHeader`).
 */
import JSZip from 'jszip'
import { headRows, type SheetHead } from '@/engine/laborator/LabHeader'
import { isXls, readXls } from '@/engine/XlsReader'
import { unescapeXml as unescape, xmlAttr as attr } from '@/engine/xml'

/** Текст строки с форматированием: все `<t>`, кроме фонетических подсказок (`<rPh>`). */
const richText = (xml: string) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1]!)).join('')

/** Номер колонки по адресу ячейки: «H5» → 8. */
const columnOf = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)

/** Путь части книги по ссылке из `workbook.xml.rels`: «worksheets/sheet1.xml» или «/xl/worksheets/sheet1.xml». */
const partPath = (target: string) => (target.startsWith('/') ? target.slice(1) : `xl/${target}`)

/** Список листов книги. */
const WORKBOOK = 'xl/workbook.xml'

/** Состояния скрытого листа (`state` у `<sheet>`). */
const HIDDEN_STATES: readonly string[] = ['hidden', 'veryHidden']

/** Лист из `xl/workbook.xml`: имя, скрыт ли, id связи с его частью (`r:id`). */
interface WorkbookSheet {
  name: string
  hidden: boolean
  rid: string
}

/** Листы книги по порядку — из XML `xl/workbook.xml`. */
const sheetsOf = (workbook: string): WorkbookSheet[] =>
  [...workbook.matchAll(/<sheet\b[^>]*>/g)].map(([tag]) => ({
    name: unescape(attr(tag, 'name') ?? ''),
    hidden: HIDDEN_STATES.includes(attr(tag, 'state') ?? ''),
    rid: attr(tag, 'r:id') ?? '',
  }))

/**
 * Видимые листы книги (без скрытых), по порядку.
 * @throws Книга без `xl/workbook.xml` (не таблица Excel) — ошибка чтения, как у испорченного файла.
 */
export async function visibleSheets(bytes: Uint8Array): Promise<string[]> {
  const zip = await JSZip.loadAsync(bytes)
  const workbook = await zip.file(WORKBOOK)!.async('string')
  return sheetsOf(workbook).filter((s) => !s.hidden).map((s) => s.name)
}

/** Первые `rows` строк каждого листа книги (по порядку листов). */
export async function workbookHead(bytes: Uint8Array, rows: number): Promise<SheetHead[]> {
  const zip = await JSZip.loadAsync(bytes)
  const read = (name: string) => zip.file(name)?.async('string') ?? Promise.resolve('')
  const [workbook, rels, shared] = await Promise.all([read(WORKBOOK), read('xl/_rels/workbook.xml.rels'), read('xl/sharedStrings.xml')])
  const strings = [...shared.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => richText(m[1]!))
  const targets = new Map([...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], 'Id') ?? '', attr(m[0], 'Target') ?? '']))
  const sheets = sheetsOf(workbook).map(({ name, rid }) => ({ name, target: targets.get(rid) ?? '' }))
  return Promise.all(sheets.map(async ({ name, target }) => ({ name, rows: target ? sheetHead(await read(partPath(target)), strings, rows) : new Map() })))
}

/** Первые `rows` строк каждого листа книги .xlsx (`workbookHead`) или .xls (`readXls`) — по первым байтам файла. */
export async function tableHead(bytes: Uint8Array, rows: number): Promise<SheetHead[]> {
  if (!isXls(bytes)) return workbookHead(bytes, rows)
  return readXls(bytes, rows).map((sheet) => ({ name: sheet.name, rows: headRows(sheet.rows, rows) }))
}

/** Первые `limit` строк XML листа: строка → колонка → текст. */
function sheetHead(xml: string, strings: readonly string[], limit: number): Map<number, Map<number, string>> {
  const out = new Map<number, Map<number, string>>()
  // номер строки и адрес ячейки в файле необязательны: без них — следующие по порядку
  let r = 0
  for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    r = Number(attr(row[1]!, 'r') ?? r + 1)
    if (r > limit) break
    const cells = new Map<number, string>()
    let c = 0
    for (const cell of (row[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = cell[1]!
      const body = cell[2] ?? ''
      const ref = attr(tag, 'r')
      c = ref ? columnOf(ref) : c + 1
      const type = attr(tag, 't')
      const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
      const text = type === 's' ? strings[Number(value)] : type === 'inlineStr' ? richText(body) : value === undefined ? undefined : unescape(value)
      if (text) cells.set(c, text)
    }
    if (cells.size) out.set(r, cells)
  }
  return out
}
