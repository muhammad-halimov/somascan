/**
 * Синтетические книги для проверок: маленькие Consum, Sarjele и Probe того же строения, что настоящие
 * (настоящие файлы завода в репозиторий не кладутся).
 *
 *   Probe, лист «2026»: шапка в строках 5–6, плавки с 7-й строки (кол-во, плавка, производитель, Ø бобины / Ø прутка).
 *   Consum, лист «Decont Lunar»: месяц в строке 2, шапка 7–9 (ELEMENT в C, расход с AK), проект — объединение в A.
 *   Sarjele, лист проекта: блок «EL-1» итогового вида (Model ID | Model | ø | Sarje | Name | KG), строка без плавки.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import ExcelJS from 'exceljs'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import { MemorySink } from '../src/engine/RunReport'
import { SyncEngine } from '../src/engine/SyncEngine'
import type { RunSummary } from '../src/shared/protocol'
import { xlsBytes, type XlsValue } from './xlsWriter'

/** Название проекта и листа. */
export const PROJECT = 'PROIECT TEST'
/** Коды материала. */
export const CODE_BOB8 = 11044001
export const CODE_BAR10 = 11044002

/** Тонкая рамка. */
const thin = { style: 'thin', color: { argb: 'FF000000' } } as const
const box: Partial<ExcelJS.Borders> = { left: thin, right: thin, top: thin, bottom: thin }

/** Плавка в Probe. */
export interface ProbeHeat {
  sarja: string
  qty: number
  producer: string
  bob?: number
  bar?: number
}

/** Probe: лист «2026». */
export async function writeProbe(file: string, heats: ProbeHeat[]): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('2026')
  ws.getCell('A5').value = 'Data'
  ws.getCell('B5').value = 'Cantitatea'
  ws.getCell('C5').value = 'Sarja'
  ws.getCell('D5').value = 'Producator'
  ws.getCell('E6').value = 'Bobina'
  ws.getCell('F6').value = 'Bara'
  heats.forEach((h, i) => {
    const r = 7 + i
    ws.getCell(r, 2).value = h.qty
    ws.getCell(r, 3).value = h.sarja
    ws.getCell(r, 4).value = h.producer
    if (h.bob) ws.getCell(r, 5).value = h.bob
    if (h.bar) ws.getCell(r, 6).value = h.bar
  })
  await wb.xlsx.writeFile(file)
}

/** Строка Consum: элемент и расход по кодам. */
export interface ConsumRow {
  name: string
  buc: number
  bob8?: number
  bar10?: number
}

/** Consum: лист «Decont Lunar», один проект. */
export async function writeConsum(file: string, rows: ConsumRow[], month = 'OCTOMBRIE'): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Decont Lunar')
  ws.getCell('C2').value = `LUNA ${month} 2026`
  ws.getCell('C7').value = 'ELEMENT'
  ws.getCell('D7').value = 'Buc'
  ws.getCell(7, 37).value = 'Ø8'
  ws.getCell(8, 37).value = 'BOBINA'
  ws.getCell(9, 37).value = CODE_BOB8
  ws.getCell(7, 38).value = 'Ø10'
  ws.getCell(8, 38).value = 'BARA'
  ws.getCell(9, 38).value = CODE_BAR10
  ws.getCell(6, 40).value = 'TOTAL / ELEMENT'
  ws.getCell(6, 40).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8392B' } }
  ws.getCell(6, 41).value = 'ID sync'
  rows.forEach((x, i) => {
    const r = 10 + i
    ws.getCell(r, 2).value = i + 1
    ws.getCell(r, 3).value = x.name
    ws.getCell(r, 4).value = x.buc
    if (x.bob8) ws.getCell(r, 37).value = x.bob8
    if (x.bar10) ws.getCell(r, 38).value = x.bar10
  })
  ws.getCell('A10').value = PROJECT
  ws.mergeCells(10, 1, 9 + Math.max(rows.length, 2), 1)
  await wb.xlsx.writeFile(file)
}

/** Sarjele: лист проекта с одним блоком «EL-1» (строка Ø8 Bobina без плавки). */
export async function writeSarjele(file: string): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet(PROJECT)
  // заголовок: название (C2:F2) и дата (G2); шапка в строке 3: B Model ID … G KG
  ws.getCell('C2').value = 'EL-1'
  ws.mergeCells('C2:F2')
  ws.getCell('G2').value = '01.10.26'
  ;['Model ID', 'Model', 'ø', 'Sarje', 'Name', 'KG'].forEach((h, i) => (ws.getCell(3, 2 + i).value = h))
  ws.getCell('B4').value = CODE_BOB8
  ws.getCell('C4').value = 'Bobina'
  ws.getCell('D4').value = 8
  for (let r = 2; r <= 4; r++) for (let c = 3; c <= 7; c++) ws.getCell(r, c).border = box
  await wb.xlsx.writeFile(file)
}

/** Папка с тремя книгами для одного прогона. */
export interface Workspace {
  dir: string
  consum: string
  sarjele: string
  probe: string
  links: string
  /** Окружение движка. */
  env: NodeJS.ProcessEnv
}

/** Создаёт временную папку с книгами по умолчанию. */
export async function makeWorkspace(): Promise<Workspace> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-test-'))
  const ws: Workspace = {
    dir,
    consum: path.join(dir, 'Consum.xlsx'),
    sarjele: path.join(dir, 'Sarjele.xlsx'),
    probe: path.join(dir, 'Probe.xlsx'),
    links: path.join(dir, 'links.json'),
    env: {},
  }
  ws.env = {
    PROJECTS_CFG: JSON.stringify([{ name: PROJECT, aliases: [], sheet: PROJECT, prefix: 'PT', enabled: true, create: true }]),
    PROBE_SHEETS: '2026',
    LINKS: ws.links,
    ACTIVE_SOURCES: JSON.stringify(['Consum.xlsx']),
    BACKUP_DAYS: '30',
  }
  await writeProbe(ws.probe, [
    { sarja: 'H100', qty: 1000, producer: 'ALFA', bob: 8 },
    { sarja: 'H200', qty: 500, producer: 'BETA', bob: 8 },
    { sarja: 'H300', qty: 200, producer: 'GAMA', bar: 10 },
  ])
  await writeConsum(ws.consum, [
    { name: 'EL-1', buc: 2, bob8: 300 },
    { name: 'EL-2', buc: 4, bar10: 200 },
  ])
  await writeSarjele(ws.sarjele)
  return ws
}

/** Значение ячейки как текст. */
export async function cellAt(file: string, sheet: string, address: string): Promise<string> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(file)
  const v = wb.getWorksheet(sheet)!.getCell(address).value
  return v == null ? '' : String(v)
}

/** Прогон движка в папке `dir`: код выхода, технический текст и итог (`JSON_OUT`). */
export async function runEngine(dir: string, argv: string[], env: Record<string, string> = {}, signal?: AbortSignal) {
  const jsonOut = path.join(dir, 'out.json')
  const sink = new MemorySink()
  const code = await new SyncEngine(parseEngineOptions(argv, { ...env, JSON_OUT: jsonOut, BACKUP_DAYS: '30' }), sink, new Date(), signal).run()
  return { code, text: [...sink.lines, ...sink.warnings].join('\n'), summary: JSON.parse(fs.readFileSync(jsonOut, 'utf8')) as RunSummary }
}

/** PNG `width`×`height` с прозрачным фоном и непрозрачной полосой посередине. */
export function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 6, 0, 0, 0], 8)
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4, y === height >> 1 ? 0xff : 0)])))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

// ── Таблица лаборатории ──────────────────────────────────────────────────────

/** День 2026 года (по умолчанию — ноября) в полночь UTC. */
export const day = (d: number, m = 11) => new Date(Date.UTC(2026, m - 1, d))

/** Шапка таблицы лаборатории (строка 5), как в настоящей: результат — прочность, бюллетень и дата в одной ячейке. */
export const LAB_HEAD = ['Data turn. elem.', 'Obiectul \nNr.Proiect', 'Denum \nelem. pref.', 'Simbol\nElement\nPrefabricat', 'Nr.\nproba', 'Seria elem\nPrefabricat', 'Clasa beton', 'Rc decofr.\nNr.bul./\nData', 'Rci transf.\nNr.bul./\nData', 'Rc transf.\nNr.bul./\nData', 'Rc livrare\nNr.bul./\nData', 'Rc 28 zile', 'Nr.bul./Data', 'OBSERVATII\nTIP ADITIV']

/** Ячейки листа: заголовок, шапка в строке 5 и строки с 6-й (`rows[i]` — строка `6 + i`). */
export function labCells(rows: ReadonlyArray<Record<string, XlsValue>>): Record<string, XlsValue> {
  const cells: Record<string, XlsValue> = { A1: 'SOMACO GRUP PREFABRICATE SRL' }
  LAB_HEAD.forEach((h, i) => (cells[`${String.fromCharCode(65 + i)}5`] = h))
  rows.forEach((values, i) => {
    for (const [column, value] of Object.entries(values)) cells[`${column}${6 + i}`] = value
  })
  return cells
}

/** Книга с листом «Sheet1» из ячеек: `.xls` — Excel 97–2003 (`xlsWriter`), иначе .xlsx (ExcelJS). */
export async function writeCells(file: string, cells: Record<string, XlsValue>): Promise<void> {
  if (file.toLowerCase().endsWith('.xls')) {
    fs.writeFileSync(file, xlsBytes([{ name: 'Sheet1', cells }]))
    return
  }
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  for (const [address, value] of Object.entries(cells)) ws.getCell(address).value = typeof value === 'object' && !(value instanceof Date) ? value.formula : value
  await wb.xlsx.writeFile(file)
}

/**
 * Таблица лаборатории для фиши (шапка в строке 5, как настоящая): «Rc decofr.» — H, «Rci transf.» — I,
 * «Rc transf.» — J; результат — одной ячейкой «прочность↵бюллетень/дата». `.xls` — книгой Excel 97–2003.
 */
export async function writeLaborator(file: string): Promise<void> {
  const po08 = 'PREDALE POD \nPO 08'
  // «Data turn. elem.» (A) не в счёт: у подходящих строк она нарочно далеко, у неподходящей — в окне
  await writeCells(file, labCells([
    // 6: «Data» (ср 28.10) за 4 рабочих дня до «TURNAT LA» (вт 03.11) — не подходит; до пн 02.11 — 3, подходит
    { A: day(2), C: po08, D: 'TIP 1', F: '92/8752-P-1-1323÷1350', H: '36.1\n1151B/28.10.2026' },
    // 7: другой элемент (TIP 1f)
    { A: day(2), C: po08, D: 'TIP 1f', F: '92/8752-P-1f-26;27;28', H: '30.1\n1158B/03.11.2026' },
    // 8: подходит, серии рапорта нет
    { A: day(1, 1), C: po08, D: 'TIP 1', F: '92/8752-P-1-1351÷1378', H: '33.3\n1158B/03.11.2026' },
    // 9: другой мост (PO 01)
    { A: day(2), C: 'PREDALE POD \nPO 01', D: 'TIP 1', F: '92/8752-P-1-1÷20', H: '40\n1159B/03.11.2026' },
    // 10: опечатка в дате — ячейка не разбирается, строка пропускается
    { A: day(3), C: po08, D: 'TIP 1', F: '92/8752-P-1-1379÷1400', H: '34.8\n1145B/3 0.10.2026' },
    // 11: подходит, с серией рапорта (628 в 620÷640)
    { C: po08, D: 'TIP 1', F: '92/8752-P-1-620÷640', H: '35\n1200B/31.10.2026' },
    // 12: преднапряжённая балка — «Rc transf.» (J); «Rci transf.» (I) — то же, «Rc decofr.» (H) — не то
    { C: 'GRINDA POD', D: '210-C2a', F: '92/8752-G-210-1÷5', H: '30\n1190B/20.11.2026', I: '52.4\n1201B/20.11.2026', J: '52.4\n1201B/20.11.2026' },
  ]))
}
