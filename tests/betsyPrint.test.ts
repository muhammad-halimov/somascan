/**
 * Печать фиши из Betsy (контроль качества, «Запись»): цвета доски, жёсткие проверки выделенного, постобработка
 * фиши (один элемент, серии диапазоном, без DoP), порядок печати — с подделкой Betsy вместо окон Windows,
 * листание доски — с подделкой драйвера окон, клиент драйвера окон — с подделкой вместо PowerShell. Настоящий Betsy
 * в проверках не нужен.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import JSZip from 'jszip'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import type { BetsyDesk } from '../src/engine/betsy/print/BetsyDesk'
import { BetsyPrinter, fisaFileName } from '../src/engine/betsy/print/BetsyPrinter'
import { BetsyUi } from '../src/engine/betsy/print/BetsyUi'
import { classifyCell } from '../src/engine/betsy/print/BoardColors'
import { fixFisa, seriesLabel } from '../src/engine/betsy/print/FisaDocx'
import { checkBoard, checkSelection, parseInteger, parseNumber, type ReportRow, type SelectionFacts } from '../src/engine/betsy/print/SelectionChecks'
import { WinDriver, WinDriverError, type Rect } from '../src/engine/betsy/print/windows/WinDriver'
import { CancelledError, cancelSignal } from '../src/engine/Cancel'
import { FISA_SIGNERS, signedRows, signFisa } from '../src/engine/betsy/print/FisaSignature'
import { BetsyReport } from '../src/engine/betsy/BetsyReport'
import { MemorySink, RunReport } from '../src/engine/RunReport'
import { MessageError } from '../src/shared/messages'
import { rangeText } from '../src/shared/ranges'
import { ENGINE_CANCEL, ENGINE_EXIT, isCancellable, runOutcome } from '../src/shared/protocol'
import { betsyDir, canWriteBetsy, DEFAULT_SETTINGS, deskFile, parseSettings, usesBetsy } from '../src/shared/settings'
import { png, writeLaborator } from './fixtures'

// ── Фиша, как её печатает Betsy ─────────────────────────────────────────────

/** Абзац в рамке (`h` — высота, twips). */
const frame = (x: number, y: number, w: number, text = '', pageBreak = false, h = 300) =>
  `<w:p><w:pPr><w:framePr w:w="${w}" w:h="${h}" w:hRule="exact" w:wrap="auto" w:vAnchor="page" w:hAnchor="margin" w:x="${x}" w:y="${y}"/></w:pPr>` +
  `${text ? `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>` : ''}${pageBreak ? '<w:r><w:br w:type="page"/></w:r>' : ''}</w:p>`

/** Ответственные по строкам операций фиши (как в шаблонах Betsy). */
const ARMAT_ROWS = [
  ['Sef. echipa turnare:', 'Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Sef atelier carcase armatura:', 'Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Sef  statie betoane:', 'Laborant:', 'Operator pupitru:'],
  ['Sef  echipa turnare:', 'Inginer Tehnolog:', 'Ing. Calitate:'],
  ['Sef Laborator:'],
  ['Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Inginer controlul calitatii:'],
  ['Sef atelier carcase armatura:'],
]
const PREC_ROWS = [
  ARMAT_ROWS[0]!,
  ARMAT_ROWS[1]!,
  ARMAT_ROWS[2]!,
  ['Resp. precomprimare:', 'Operator tensionist:'],
  ARMAT_ROWS[3]!,
  ['Sef  echipa turnare:', 'Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Sef Laborator:'],
  ['Inginer Tehnolog:', 'Inginer controlul calitatii:'],
  ['Inginer controlul calitatii:'],
  ['Sef atelier carcase armatura:'],
]

/** Таблица операций: заголовки, номер операции на всю высоту строки, у ответственного — имя и ячейка «Semnatura». */
function table(rows: readonly (readonly string[])[]): Array<[number, number, number, string, number]> {
  const out: Array<[number, number, number, string, number]> = [[43, 3500, 263, 'Nr', 300], [4830, 3500, 2494, 'RESP.OPERATIE FUNCTIE', 300], [7397, 3500, 2692, 'Nume', 300], [10162, 3500, 1156, 'Semnatura', 300]]
  let y = 3893
  rows.forEach((roles, i) => {
    // как в настоящей фише Armat: номер строки 7 — только на первую подстроку, ниже — пустая рамка
    const short = i === 6 && roles.length > 1
    out.push([43, y, 263, `${i + 1}.`, (short ? 1 : roles.length) * 300])
    if (short) out.push([43, y + 300, 263, '', (roles.length - 1) * 300])
    roles.forEach((role, k) => {
      const at = y + k * 300
      out.push([4830, at, 2494, role, 300], [7395, at, 2696, role.includes('calitat') ? 'Controlor A, Controlor B' : 'Tehnolog A', 300], [10134, at, 1182, '', 300], [10162, at, 1156, '', 300])
    })
    y += roles.length * 300
  })
  return out
}

/** Высота строки 6 таблицы операций Armat (результат лаборатории): под пятью строками ответственных. */
const LAB_ROW_Y = 3893 + ARMAT_ROWS.slice(0, 5).reduce((n, roles) => n + roles.length, 0) * 300

/** Заголовок фиши, колонка «Data» и строка результата лаборатории (описание с точками и ячейка даты) — как в фише Armat. */
const LAB_FRAMES: Array<[number, number, number, string, number]> = [
  [4500, 900, 4400, 'FISA PRODUS ELEMENTE DIN BETON ARMAT', 600],
  [3600, 3500, 1100, 'Data', 300],
  [330, LAB_ROW_Y, 3200, '  a)Rezistenta betonului la decofrare ………........N/mm2', 300],
  [3600, LAB_ROW_Y, 1100, '', 300],
]

/**
 * Страница элемента: COD ELEMENT, Serie, DoP, TURNAT LA, таблица операций (`lab` — и строка результата лаборатории);
 * в конце — разрыв страницы.
 */
const page = (code: string, serie: number, dop: number, last: boolean, rows = ARMAT_ROWS, lab = false) => {
  const frames: Array<[number, number, number, string, number]> = [
    [293, 2523, 1549, 'COD ELEMENT:', 300],
    [1898, 2523, 5603, code, 300],
    [293, 2835, 662, 'Serie:', 300],
    // серия — как в Betsy: тысячи через запятую («1,021»)
    [1011, 2835, 968, serie.toLocaleString('en-US'), 300],
    [2006, 2835, 540, 'DoP:', 300],
    [2574, 2835, 1384, String(dop), 300],
    [7556, 2816, 1277, 'TURNAT LA:', 300],
    [8889, 2816, 1693, '03/11/2026', 300],
    ...table(rows),
    ...(lab ? LAB_FRAMES : []),
  ]
  return frames.map(([x, y, w, text, h], i) => frame(x, y, w, text, !last && i === frames.length - 1, h)).join('')
}

/** Фиша на несколько элементов (серии подряд с `first`); `rows` — таблица операций (Armat или Prec). */
async function fisaDocx(series: number[], code: (i: number) => string = () => 'PO08-TIP1', rows = ARMAT_ROWS, lab = false): Promise<Buffer> {
  const body = series.map((s, i) => page(code(i), s, 636667 + i, i === series.length - 1, rows, lab)).join('') + '<w:sectPr><w:pgSz w:w="11908" w:h="16833"/></w:sectPr>'
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
}

/** Подпись технолога (PNG) во временной папке. */
const signatureFile = () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-sign-')), 'calitate.png')
  fs.writeFileSync(file, png(60, 20))
  return file
}

const documentXml = async (bytes: Uint8Array) => (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string')
const texts = (xml: string) => [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1])

// ── Выделенное в Betsy ──────────────────────────────────────────────────────

const ro = (n: number, patch: Partial<Record<string, string>> = {}): ReportRow[] =>
  Array.from({ length: n }, () => ({ 'Project No': '92/8752', Element: 'PO08-TIP1', Description: 'PREDALA POD', PlasaKG: '12,5', LaminatKG: '', ToronKG: '0', ...patch }))
const po = (series: number[], patch: Partial<Record<string, string>> = {}): ReportRow[] =>
  series.map((s) => ({ 'Project Name': 'OCOLIRE', Element: 'PO08-TIP1', Description: 'PREDALA POD', C1: 'C35/45', Vol: '1.25', 'Sr No': `${s} of 700`, ...patch }))
const facts = (patch: Partial<SelectionFacts> = {}): SelectionFacts => ({
  pcs: 3,
  board: { selected: ['A', 'B', 'C'].map((name) => ({ name, state: 'green' as const })), covered: 0 },
  reinforcement: ro(3),
  production: po([628, 629, 630]),
  ...patch,
})
const failedCodes = (f: SelectionFacts) => checkSelection(f).checks.filter((c) => !c.ok).map((c) => c.msg.code)

// ── Тесты ────────────────────────────────────────────────────────────────────

test('серии диапазоном: подряд — «628:630»; с разрывами — основные диапазоны и одиночные в скобках', () => {
  assert.deepEqual(seriesLabel([628, 629, 630]), { text: '628:630', warnings: [] })
  assert.deepEqual(seriesLabel([1, 2, 3, 109, 5, 6, 7]), { text: '1:3, 5:7 [109]', warnings: ['gaps'] }, 'порядок страниц — не предупреждение')
  assert.deepEqual(seriesLabel([5, 5, 6]), { text: '5:6', warnings: ['duplicates'] })
  assert.deepEqual(seriesLabel([42]), { text: '42', warnings: [] })
  assert.equal(fisaFileName(new Date(2026, 11, 1, 9, 5, 7), '3f9a1c'), 'Betsy report 01.12.2026-09.05.07 3f9a1c.docx', 'время — через точки: двоеточие в именах файлов Windows запрещено')
})

test('цвет ячейки доски: состояние и выделение (тёмный слой поверх)', () => {
  assert.deepEqual(classifyCell([0, 128, 0]), { state: 'green', selected: false })
  assert.deepEqual(classifyCell([14, 80, 70]), { state: 'green', selected: true })
  assert.deepEqual(classifyCell([90, 118, 70]), { state: 'yellow', selected: true })
  assert.deepEqual(classifyCell([255, 255, 255]), { state: 'empty', selected: false })
  assert.deepEqual(classifyCell([10, 10, 10]), { state: 'unknown', selected: false })
})

test('проверки выделенного: всё сходится — Armat, серии подряд; ToronKG > 0 — Prec', () => {
  const ok = checkSelection(facts())
  assert.equal(ok.passed, true)
  assert.equal(ok.kind, 'armat')
  assert.equal(ok.element, 'PO08-TIP1')
  assert.deepEqual(ok.series, [628, 629, 630])
  assert.equal(checkSelection(facts({ reinforcement: ro(3, { ToronKG: '4,2' }) })).kind, 'prec')
  // «Sr No» больше тысячи — с разделителем тысяч, как пишет Betsy
  const big = checkSelection(facts({ production: po([999, 1000, 1001]).map((r, i) => ({ ...r, 'Sr No': ['999 of 1,242', '1,000 of 1,242', '1,001 of 1,242'][i]! })) }))
  assert.equal(big.passed, true, big.checks.filter((c) => !c.ok).map((c) => c.msg.code).join())
  assert.deepEqual(big.series, [999, 1000, 1001])
  assert.equal(parseInteger('1,021'), 1021)
  assert.equal(parseInteger('968'), 968)
  assert.equal(parseInteger('12,5'), null)
  assert.equal(parseNumber('1,234.50'), 1234.5)
  assert.equal(parseNumber('12,5'), 12.5)
  assert.equal(parseNumber(''), null)
})

test('проверки выделенного: каждая причина отказа — своя проверка', () => {
  assert.deepEqual(failedCodes(facts({ board: { selected: [{ name: 'A', state: 'green' }, { name: 'B', state: 'yellow' }, { name: 'C', state: 'green' }], covered: 0 } })), ['betsyPrint.check.green'])
  assert.deepEqual(failedCodes(facts({ board: { selected: [{ name: 'A', state: 'green' }, { name: 'B', state: 'green' }], covered: 1 } })), ['betsyPrint.check.covered', 'betsyPrint.check.cells'])
  assert.deepEqual(failedCodes(facts({ production: po([628, 630, 631]) })), ['betsyPrint.check.srConsecutive'])
  assert.deepEqual(failedCodes(facts({ production: po([628, 628, 629]) })), ['betsyPrint.check.srUnique', 'betsyPrint.check.srConsecutive'])
  assert.deepEqual(failedCodes(facts({ production: [...po([628, 629]), ...po([630], { 'Sr No': '630 of 800' })] })), ['betsyPrint.check.srBatch'])
  assert.deepEqual(failedCodes(facts({ reinforcement: [...ro(2), ...ro(1, { PlasaKG: '13' })] })), ['betsyPrint.check.same'])
  assert.deepEqual(failedCodes(facts({ production: po([628, 629, 630], { Element: 'PO08-TIP2' }) })), ['betsyPrint.check.element'])
  assert.deepEqual(failedCodes(facts({ reinforcement: ro(2) })), ['betsyPrint.check.rows'])
  assert.deepEqual(failedCodes(facts({ pcs: 0, board: { selected: [], covered: 0 }, reinforcement: [], production: [] })).slice(0, 2), ['betsyPrint.check.pcs', 'betsyPrint.check.green'])
})

test('фиша: остаётся первый элемент, серия диапазоном, DoP убран, рамка серии шире; повторно — не меняется', async () => {
  const fixed = await fixFisa(await fisaDocx([628, 629, 630]), { pcs: 3, item: 'PO08-TIP1', series: [628, 629, 630] })
  assert.equal(fixed.elements, 3)
  assert.equal(fixed.pages, 3)
  assert.deepEqual(fixed.series, [628, 629, 630])
  assert.deepEqual(fixed.dops, [636667, 636668, 636669])
  assert.equal(fixed.serie, '628:630')
  assert.equal(fixed.dopRemoved, true)
  const xml = await documentXml(fixed.bytes!)
  assert.deepEqual(texts(xml).slice(0, 6), ['COD ELEMENT:', 'PO08-TIP1', 'Serie:', '628:630', 'TURNAT LA:', '03/11/2026'])
  assert.match(xml, /w:w="1150"[^>]*w:x="1011"/, 'рамка серии — под «628:630»')
  assert.doesNotMatch(xml, /w:type="page"/, 'разрывов страниц нет')
  assert.match(xml, /<w:sectPr>/, 'свойства раздела остались')
  const again = await fixFisa(fixed.bytes!, { pcs: 3, item: 'PO08-TIP1', series: [628, 629, 630] })
  assert.equal(again.bytes, null)
  assert.equal(again.serie, '628:630')

  // серии больше тысячи: «999», «1,000», «1,001» → «999:1001»
  const big = await fixFisa(await fisaDocx([999, 1000, 1001]), { pcs: 3, item: 'PO08-TIP1', series: [999, 1000, 1001] })
  assert.deepEqual(big.series, [999, 1000, 1001])
  assert.equal(big.serie, '999:1001')
  assert.deepEqual(texts(await documentXml(big.bytes!)).slice(2, 4), ['Serie:', '999:1001'])
})

test('фиша не совпала с выделенным или в ней разные изделия — ошибка, файл не меняется', async () => {
  const code = (e: unknown) => (e as { msg?: { code: string } }).msg?.code
  await assert.rejects(fixFisa(await fisaDocx([628, 629]), { pcs: 3, item: 'PO08-TIP1', series: [628, 629, 630] }), (e) => code(e) === 'betsyPrint.docxMismatch')
  await assert.rejects(fixFisa(await fisaDocx([628, 629, 630]), { pcs: 3, item: 'PO08-TIP2', series: [628, 629, 630] }), (e) => code(e) === 'betsyPrint.docxMismatch')
  await assert.rejects(fixFisa(await fisaDocx([628, 629], (i) => (i ? 'C2' : 'PO08-TIP1')), null), (e) => code(e) === 'betsyPrint.docxMixed')
  const table = new JSZip()
  table.file('word/document.xml', '<w:document xmlns:w="x"><w:body><w:tbl></w:tbl></w:body></w:document>')
  await assert.rejects(fixFisa(await table.generateAsync({ type: 'nodebuffer' }), null), (e) => code(e) === 'betsyPrint.docxStructure')
})

/**
 * Подделка Betsy: выделение, отчёты и «печать» синтетической фиши; что вызывалось — в `calls`, Esc оператора —
 * `escape()` (после `hold`).
 * @param onReport Вызывается при чтении отчёта (проверки отмены).
 */
function fakeDesk(over: Partial<SelectionFacts> = {}, onReport: () => void = () => undefined, labRow = false) {
  const f = facts(over)
  const calls: string[] = []
  const operator: { escape: () => void } = { escape: () => assert.fail('мышь не заблокирована') }
  const desk: BetsyDesk = {
    hold: async (onEscape) => void (calls.push('hold'), (operator.escape = onEscape)),
    release: async () => void calls.push('release'),
    attach: async () => (calls.push('attach'), { title: 'BETSY.NET — Somaco', pid: 42 }),
    preflight: async () => void calls.push('preflight'),
    focus: async () => (calls.push('focus'), true),
    prepare: async () => void calls.push('prepare'),
    selection: async () => ({ pcs: f.pcs, text: `Pcs: ${f.pcs}` }),
    boardForPrint: async () => (calls.push('board'), f.board),
    visibleBoard: async () => (calls.push('visibleBoard'), f.board),
    report: async (kind) => (calls.push(kind), onReport(), kind === 'reinforcement' ? [...f.reinforcement] : [...f.production]),
    setTemplate: async (template) => void calls.push(`template:${template}`),
    printDocx: async (_template, file) => {
      calls.push(`print:${path.basename(file)}`)
      const selected = checkSelection(f)
      fs.writeFileSync(file, await fisaDocx(selected.series, () => selected.element, undefined, labRow))
      return true
    },
    closePopups: async () => void calls.push('closePopups'),
    centerCursor: async () => void calls.push('center'),
    close: () => void calls.push('close'),
  }
  return { desk, calls, operator }
}

/**
 * Печать с подделкой Betsy в новую директорию; отмена во время чтения отчёта — из программы или Esc оператора;
 * `signatures` — файлы подписей технолога и цеха (нет — не выбрана); `lab` — таблица лаборатории и подпись лаборанта
 * (тогда в фише есть и строка результата лаборатории).
 */
async function print(apply: boolean, over: Partial<SelectionFacts> = {}, cancelOnReport: 'program' | 'escape' | null = null, signatures: { inspector?: string; atelier?: string } = {}, lab: { table: string; signature?: string } | null = null) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-print-')), 'Rapoarte')
  const cancel = new AbortController()
  const fake = fakeDesk(over, () => (cancelOnReport === 'program' ? cancel.abort() : cancelOnReport === 'escape' ? fake.operator.escape() : undefined), !!lab)
  const { desk, calls } = fake
  const sink = new MemorySink()
  const report = new RunReport(sink, 'betsy-print', apply)
  let code: number
  let error: unknown = null
  try {
    code = await new BetsyPrinter({ dir, apply, backupDays: 30, signatures: { inspector: signatures.inspector ?? '', atelier: signatures.atelier ?? '' }, lab: lab?.table ?? '', labSignature: lab?.signature ?? '' }, report, '2026-12-01T10-00-00-000Z', cancel.signal, async () => desk).run()
  } catch (e) {
    error = e
    if (!(e instanceof CancelledError)) report.fail((e as { msg: never }).msg)
    code = 1
  }
  return { dir, calls, code, summary: report.summary, error, text: [...sink.lines, ...sink.warnings].join('\n') }
}

test('подписи: технолог — строки «Inginer controlul calitatii» (Armat 1, 2, 3, 5, 7, 8, Prec 1, 2, 3, 6, 8, 9), цех — «Sef atelier carcase armatura» (Armat 2, 9, Prec 2, 10)', async () => {
  const image = { png: new Uint8Array(png(60, 20)), width: 60, height: 20 }
  const workshop = { png: new Uint8Array(png(80, 20)), width: 80, height: 20 }
  // только технолог
  const inspector = await signFisa(await fisaDocx([628]), { inspector: image })
  assert.deepEqual(inspector.rows, { inspector: [...FISA_SIGNERS.inspector.rows.armat] })
  assert.deepEqual(await signedRows(inspector.bytes), { inspector: [1, 2, 3, 5, 7, 8], atelier: [] })
  assert.equal((await documentXml(inspector.bytes)).match(/<w:drawing>/g)?.length, 6, 'по одной подписи на строку технолога, технолог и цех — без подписи')

  // технолог и цех
  const armat = await signFisa(await fisaDocx([628]), { inspector: image, atelier: workshop })
  assert.deepEqual(armat.rows, { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] })
  assert.deepEqual(await signedRows(armat.bytes), { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] })
  assert.equal((await documentXml(armat.bytes)).match(/<w:drawing>/g)?.length, 8)
  const prec = await signFisa(await fisaDocx([3], () => '210-C2a', PREC_ROWS), { inspector: image, atelier: workshop })
  assert.deepEqual(prec.rows, { inspector: [...FISA_SIGNERS.inspector.rows.prec], atelier: [...FISA_SIGNERS.atelier.rows.prec] })
  assert.deepEqual(FISA_SIGNERS.atelier.rows.prec, [2, 10])

  // повторная подпись заменяет прежнюю: рисунков столько же, изображений — по одному на подписывающего
  const again = await signFisa(armat.bytes, { inspector: image, atelier: workshop })
  const zip = await JSZip.loadAsync(again.bytes)
  assert.equal((await documentXml(again.bytes)).match(/<w:drawing>/g)?.length, 8)
  assert.deepEqual(Object.keys(zip.files).filter((n) => n.startsWith('word/media/') && !n.endsWith('/')).sort(), ['word/media/somasync-atelier.png', 'word/media/somasync-inspector.png'])
  const ids = [...(await documentXml(again.bytes)).matchAll(/<wp:docPr id="(\d+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, 8, 'у каждого рисунка свой номер')

  // нет колонки «Semnatura» — не фиша этого вида
  const bare = new JSZip()
  bare.file('word/document.xml', `<w:document xmlns:w="x"><w:body>${frame(43, 3893, 263, '1.')}</w:body></w:document>`)
  await assert.rejects(signFisa(await bare.generateAsync({ type: 'uint8array' }), { inspector: image }), (e) => e instanceof MessageError && e.msg.code === 'betsyPrint.signLayout')
})

test('печать: подписи технолога и цеха ставятся вместе с постобработкой и проверяются после записи; не выбрана — её строки без подписи, с предупреждением', async () => {
  const both = await print(true, {}, null, { inspector: signatureFile(), atelier: signatureFile() })
  assert.equal(both.code, 0)
  assert.deepEqual(both.summary.print?.signed, { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] })
  assert.deepEqual(await signedRows(fs.readFileSync(path.join(both.dir, both.summary.print!.file!))), { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] })
  assert.deepEqual(both.summary.warnings, [{ code: 'betsyPrint.labNoTable' }], 'таблица лаборатории не задана — только об этом')
  assert.match(both.text, /Подпись цеха: строки 2, 9/)

  const inspectorOnly = await print(true, {}, null, { inspector: signatureFile() })
  assert.deepEqual(inspectorOnly.summary.print?.signed, { inspector: [1, 2, 3, 5, 7, 8] })
  assert.deepEqual(inspectorOnly.summary.warnings.filter((w) => w.code !== 'betsyPrint.labNoTable'), [{ code: 'betsyPrint.noSignature', params: { who: { code: 'betsyPrint.signer.atelier' } } }])
  assert.match(inspectorOnly.text, /Подпись цеха не выбрана — её строки в фише без подписи \(вкладка «Расширенные»\)/)

  const unsigned = await print(true)
  assert.equal(unsigned.summary.print?.signed, null)
  assert.deepEqual(unsigned.summary.warnings.filter((w) => w.code === 'betsyPrint.noSignature').length, 2)
  assert.deepEqual(await signedRows(fs.readFileSync(path.join(unsigned.dir, unsigned.summary.print!.file!))), { inspector: [], atelier: [] })
})

test('печать: проверки → шаблон Armat → фиша в директории рапортов, обработана, копия до обработки', async () => {
  const { dir, calls, code, summary } = await print(true)
  assert.equal(code, 0)
  assert.equal(runOutcome(summary, code), 'wrote')
  const name = summary.print!.file!
  assert.match(name, /^Betsy report \d{2}\.\d{2}\.\d{4}-\d{2}\.\d{2}\.\d{2} [0-9a-f]{6}\.docx$/)
  const id = /([0-9a-f]{6})\.docx$/.exec(name)![1]
  // мышь оператора — заблокирована, курсор — в середине до начала и после конца; Betsy сохраняет под простым именем
  assert.deepEqual(calls, ['hold', 'center', 'attach', 'preflight', 'focus', 'board', 'reinforcement', 'production', 'template:Fisa Produs elem din Beton Armat TM', `print:Betsy report ${id}.docx`, 'closePopups', 'center', 'release', 'close'])
  assert.deepEqual(fs.readdirSync(dir).sort(), ['backup', name].sort(), 'напечатанное переименовано в имя с датой')
  assert.deepEqual({ ...summary.print!, failed: summary.print!.failed.length }, { element: 'PO08-TIP1', serie: '628:630', kind: 'armat', pcs: 3, template: 'Fisa Produs elem din Beton Armat TM', file: name, failed: 0, passed: 22, signed: null, dops: [{ serie: 628, dop: 636667 }, { serie: 629, dop: 636668 }, { serie: 630, dop: 636669 }], lab: null })
  assert.deepEqual(texts(await documentXml(fs.readFileSync(path.join(dir, name)))).slice(2, 4), ['Serie:', '628:630'])
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backup', 'Betsy')), [`2026-12-01T10-00-00-000Z_${name}`], 'копия — в папке Betsy')
})

test('печать: результат лаборатории — прочность, дата и подпись лаборанта в строку 6 фиши вместе с подписями технолога и цеха; копия таблицы', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
  const table = path.join(dir, 'Laborator.xlsx')
  await writeLaborator(table)
  const before = fs.readFileSync(table)
  const signature = path.join(dir, 'laborator.png')
  fs.writeFileSync(signature, png(40, 10))
  const done = await print(true, {}, null, { inspector: signatureFile(), atelier: signatureFile() }, { table, signature })
  assert.equal(done.code, 0, done.text)
  assert.deepEqual(done.summary.warnings, [])
  // серии фиши 628:630 — в строке 11 таблицы (620÷640), «Data» 31.10 — за рабочий день до «TURNAT LA» 03.11
  assert.deepEqual(done.summary.print?.lab, {
    element: 'PO08-TIP1', cast: '03/11/2026', reportRow: 6, column: 'Rc decofr.',
    row: 11, value: '35.0', bulletin: '1200B', date: '31.10.2026', signature: 'laborator.png', others: 1,
  })
  const saved = new Uint8Array(fs.readFileSync(path.join(done.dir, done.summary.print!.file!)))
  assert.deepEqual((await BetsyReport.open(saved)).lab, { row: 6, value: '35.0', date: '31/10/2026', signed: true })
  assert.deepEqual(await signedRows(saved), { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] }, 'подписи технолога и цеха — на своих строках')
  assert.deepEqual(fs.readFileSync(table), before, 'таблица лаборатории не меняется')
  assert.equal(fs.readdirSync(path.join(dir, 'backup', 'Laborator')).length, 1)
})

test('печать: результата лаборатории нет (нет строки элемента, таблицы или строки результата в фише) — фиша напечатана и подписана, предупреждение с причиной', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
  const table = path.join(dir, 'Laborator.xlsx')
  await writeLaborator(table)
  // другой элемент: строки в таблице нет
  const other = { reinforcement: ro(3, { Element: 'C9-TIP9' }), production: po([628, 629, 630], { Element: 'C9-TIP9' }) }
  const none = await print(true, other, null, { inspector: signatureFile(), atelier: signatureFile() }, { table })
  assert.equal(none.code, 0, none.text)
  assert.equal(runOutcome(none.summary, none.code), 'wrote')
  assert.equal(none.summary.print?.lab, null)
  assert.deepEqual(none.summary.print?.signed, { inspector: [1, 2, 3, 5, 7, 8], atelier: [2, 9] })
  const reasons = (r: typeof none) => r.summary.warnings.filter((w) => w.code === 'betsyPrint.labNotWritten').map((w) => (w.params?.reason as { code: string }).code)
  assert.deepEqual(reasons(none), ['betsy.noLabEntry'])
  // таблицы по заданному пути нет
  const gone = await print(true, {}, null, {}, { table: path.join(dir, 'нет.xlsx') })
  assert.equal(gone.code, 0)
  assert.deepEqual(reasons(gone), ['betsy.notFound'])
  assert.ok(gone.summary.print?.file, 'фиша напечатана')
})

test('номера коротко: подряд — диапазоном (DoP в журнале)', () => {
  assert.equal(rangeText([636669, 636667, 636668]), '636667–636669')
  assert.equal(rangeText([1, 2, 3, 5, 7, 8, 8]), '1–3, 5, 7–8')
  assert.equal(rangeText([]), '')
})

test('печать: демонстрационно — без «Print label»; проверки не пройдены или ничего не выделено — печати нет', async () => {
  const dry = await print(false)
  assert.equal(dry.code, 0)
  assert.equal(runOutcome(dry.summary, dry.code), 'planned')
  assert.ok(!dry.calls.some((c) => c.startsWith('print:')))
  assert.equal(fs.existsSync(dry.dir), false, 'демонстрационно директория не создаётся')

  const yellow = await print(true, { board: { selected: [{ name: 'A', state: 'green' }, { name: 'B', state: 'yellow' }, { name: 'C', state: 'green' }], covered: 0 } })
  assert.equal(yellow.code, 1)
  assert.equal(yellow.summary.error?.code, 'betsyPrint.checksFailed')
  assert.deepEqual(yellow.summary.print?.failed.map((m) => m.code), ['betsyPrint.check.green'])
  assert.ok(!yellow.calls.some((c) => c.startsWith('template:') || c.startsWith('print:')))
  assert.ok(!yellow.calls.includes('reinforcement'), 'не зелёная ячейка — сразу после доски, отчёты Betsy не открываются')
  assert.deepEqual({ kind: yellow.summary.print?.kind, template: yellow.summary.print?.template, passed: yellow.summary.print?.passed }, { kind: null, template: '', passed: 3 })
  assert.ok(yellow.calls.includes('close'), 'связь с окнами закрыта и после ошибки')

  const none = await print(true, { pcs: 0 })
  assert.equal(none.summary.error?.code, 'betsyPrint.noSelection')
})

/**
 * Доска на 10 строк, видно 4, сверху — строка 4; выделены строки 1–8, страница полосы прокрутки — 4 строки; Betsy
 * подвисает. `keyed` — доска отдаёт ключ страницы (первую ячейку и кнопки полос прокрутки): назад она листается по нему.
 * @returns Сколько раз читался список ячеек.
 */
async function pageBoard(keyed: boolean): Promise<number> {
  const [rows, view, H] = [10, 4, 7]
  let listed = 0
  // Betsy подвисает: прокрутка видна через SCROLL_LAG мс после щелчка, дорисовка — ещё через PAINT_LAG мс
  const [SCROLL_LAG, PAINT_LAG] = [500, 400]
  let [top, target, painted, scrolledAt] = [4, 4, 4, 0]
  const settle = () => {
    if (target !== top && Date.now() >= scrolledAt + SCROLL_LAG) top = target
    if (painted !== top && Date.now() >= scrolledAt + SCROLL_LAG + PAINT_LAG) painted = top
  }
  const selected = new Set([1, 2, 3, 4, 5, 6, 7, 8])
  const grid: Rect = [0, 80, 400, 200]
  const pageDown: Rect = [382, 140, 398, 196]
  const pageUp: Rect = [382, 84, 398, 120]
  const inside = (r: Rect, x: number, y: number) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]
  const clicks: string[] = []
  const element = (id: number, name: string, rect: Rect, aid = '') => ({ id, type: '', name, aid, rect })
  const main = { h: H, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const print: Rect = [500, 10, 560, 30]
  // курсор — в середине экрана, над доской
  let cursor: [number, number] = [200, 140]
  const moves: string[] = []
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main],
    root: async () => 1,
    foreground: async () => true,
    move: async (x: number, y: number) => void ((cursor = [x, y]), moves.push(`${x},${y}`)),
    cursor: async () => cursor,
    rect: async (id: number) => (id === 2 ? grid : print),
    texts: async () => (settle(), { name: '', value: null, legacyName: null, legacyValue: null, legacyDescription: null }),
    click: async (x: number, y: number) => {
      settle()
      assert.equal(target, top, 'следующий щелчок — только после прокрутки')
      if (top < rows - view && inside(pageDown, x, y)) (target = Math.min(top + view, rows - view)), clicks.push('down')
      else if (top > 0 && inside(pageUp, x, y)) (target = Math.max(top - view, 0)), clicks.push('up')
      else clicks.push('мимо')
      scrolledAt = Date.now()
    },
    find: async (_root: unknown, q: { type?: string; aid?: string; name?: string; windowed?: boolean }) => {
      settle()
      if (q.aid === 'ppcGridControl') return [element(2, '', grid, 'ppcGridControl')]
      if (q.name === 'Print') return [element(3, 'Print', print)]
      // ключ страницы: первая ячейка и кнопки полос прокрутки (промежутки у ползунка — пока есть куда листать)
      if (q.type === 'DataItem') return keyed ? [element(9, `12/2/2026 row ${top}`, [100, 100, 180, 120])] : []
      if (q.type === 'Button' && !q.name) {
        if (!keyed) return []
        const down = top < rows - view ? [element(4, 'Page Down', [382, 140 + top, 398, 196])] : []
        const up = top > 0 ? [element(5, 'Page Up', [382, 84, 398, 110 + top])] : []
        return [element(10, 'Line Up', [382, 80, 398, 84]), ...up, ...down, element(11, 'Line Down', [382, 196, 398, 200])]
      }
      // кнопки полосы прокрутки видны, пока есть куда листать
      if (q.name === 'Page Down') return top < rows - view ? [element(4, 'Page Down', pageDown)] : []
      if (q.name === 'Page Up') return top > 0 ? [element(5, 'Page Up', pageUp)] : []
      return []
    },
    cells: async () => (settle(), listed++, Array.from({ length: view }, (_, i) => ({ name: `12/2/2026 row ${top + i}`, rect: [100, 100 + i * 20, 180, 120 + i * 20] as Rect }))),
    // на экране — то, что Betsy успел нарисовать; выделенная зелёная — тёмным слоем поверх зелёного (`BoardColors`)
    colors: async (_area: Rect, rects: Rect[]) => (settle(), rects.map((r) => ({ rgb: selected.has(painted + (r[1] - 103) / 20) ? [14, 80, 70] : [0, 128, 0], top: H }))),
  }
  const details: string[] = []
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: (t) => details.push(t) })
  await ui.attach()

  const board = await ui.boardForPrint(8)
  const rowOf = (name: string) => Number(/row (\d+)/.exec(name)![1])
  assert.deepEqual(board.selected.map((c) => rowOf(c.name)).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8], 'недорисованная доска не снята: строка 9 не выделена')
  assert.ok(board.selected.every((c) => c.state === 'green'))
  assert.equal(board.covered, 0)
  // вниз до конца (кнопки Page Down больше нет), вверх, пока не нашлись все, и на страницу вниз — назад
  assert.deepEqual(clicks, ['down', 'up', 'up', 'down'])
  settle()
  assert.equal(top, 4, 'доска — где была')
  assert.ok(details.some((d) => /выделенных найдено 8 из 8/.test(d)))
  // курсор: из середины экрана — сразу к полосе прокрутки (доску листать), к Print до конца проверки не ходит
  assert.equal(moves[0], '390,192', 'первый ход — к кнопке Page Down')
  assert.ok(moves.every((m) => m.startsWith('390,')), `все ходы — по полосе прокрутки: ${moves.join(' ')}`)

  const paging = listed
  // слежение доску не листает: только видимое (Betsy дорисовал последнюю прокрутку)
  await new Promise((r) => setTimeout(r, PAINT_LAG + 50))
  clicks.length = 0
  assert.equal((await ui.visibleBoard(8)).selected.length, 4)
  assert.deepEqual(clicks, [])
  return paging
}

test('доска при печати: выделено больше, чем видно, — листается вниз, затем вверх, пока не найдутся все; Betsy подвисает — ждём; доска возвращается, где была', async () => {
  const [byNames, byKey] = await Promise.all([pageBoard(false), pageBoard(true)])
  assert.ok(byKey < byNames, `назад по ключу страницы — без списка ячеек: ${byKey} против ${byNames}`)
})

/** Цвета ячеек доски: зелёная, выделенная зелёная, выделенная жёлтая (тёмный слой поверх — `BoardColors`). */
const [GREEN, GREEN_SELECTED, YELLOW_SELECTED] = [[0, 128, 0], [14, 80, 70], [91, 119, 70]] as const

/**
 * Подделка драйвера окон с доской Betsy: главное окно, строка состояния «Pcs: N», доска с ячейками, кнопка Print.
 * Курсор — в середине доски; пока он над доской, ячейки `hover` закрыты подсказкой (своим окном); ячейки `foreign`
 * закрыты чужим окном всегда. `survey` — драйвер умеет обзор окна (`windowed`); `keyed` — доска отдаёт ключ страницы
 * (первую ячейку и кнопки полос прокрутки); `unpainted` — столько первых снимков Betsy ещё не дорисовал выделение.
 * Считает запросы: поиски (`seeks`), списки ячеек, снимки, чтения мест.
 */
function fakeBoard(o: { pcs: number; cells: Array<{ name: string; rgb: readonly number[] }>; hover?: string[]; foreign?: string[]; survey?: boolean; keyed?: boolean; unpainted?: number }) {
  const [H, TIP, OTHER] = [7, 9, 11]
  const main = { h: H, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const grid: Rect = [0, 80, 400, 500]
  const element = (id: number, type: string, name: string, rect: Rect, aid = '') => ({ id, type, name, aid, rect })
  const board = element(2, 'Table', '', grid, 'ppcGridControl')
  const print = element(3, 'MenuItem', 'Print', [500, 10, 560, 30])
  const bar = element(5, 'StatusBar', '', [0, 570, 800, 600])
  const status = element(6, 'Text', 'Static', [10, 575, 400, 595])
  const state = { cursor: [200, 300] as [number, number], top: 0, moved: 0 }
  const counts = { seeks: [] as string[], cells: 0, colors: 0, rects: 0 }
  const moves: string[] = []
  const overBoard = () => state.cursor[0] >= grid[0] && state.cursor[0] < grid[2] && state.cursor[1] >= grid[1] && state.cursor[1] < grid[3]
  const place = (i: number): Rect => [100 + state.moved, 100 + i * 20, 180 + state.moved, 120 + i * 20]
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main, ...(o.hover?.length && overBoard() ? [{ h: TIP, pid: 1, title: '', cls: 'Tooltip', rect: [150, 250, 350, 350] as Rect }] : [])],
    root: async () => 1,
    foreground: async () => true,
    move: async (x: number, y: number) => void ((state.cursor = [x, y]), moves.push(`${x},${y}`)),
    cursor: async () => state.cursor,
    rect: async (id: number) => (counts.rects++, id === board.id ? grid : print.rect),
    reset: async () => true,
    texts: async (id: number) => ({ name: id === status.id ? 'Static' : '', value: id === status.id ? `Total(s) of selected part(s) -> Pcs: ${o.pcs}   L: 1 m` : null, legacyName: null, legacyValue: null, legacyDescription: null, rect: status.rect }),
    find: async (_roots: unknown, q: { type?: string; aid?: string; name?: string; windowed?: boolean; first?: boolean }) => {
      // обзор окна: всё, что лежит в элементах со своим окном, одним обходом
      if (q.windowed && !q.type) return o.survey ? (counts.seeks.push('обзор'), [bar, status, board, print]) : []
      if (q.type === 'DataItem') return o.keyed && o.cells.length ? [element(20, 'DataItem', `${o.cells[0]!.name}/${state.top}`, place(0))] : []
      if (q.type === 'Button') return q.windowed && o.keyed ? [element(21, 'Button', 'Page Down', [382, 140 + state.top, 398, 196])] : []
      counts.seeks.push(q.aid ?? q.name ?? q.type ?? '?')
      if (q.aid === 'ppcGridControl') return [board]
      if (q.name === 'Print') return [print]
      if (q.type === 'StatusBar') return [bar]
      if (q.type === 'Text') return [status]
      return []
    },
    cells: async () => (counts.cells++, o.cells.map((c, i) => ({ name: c.name, rect: place(i) }))),
    colors: async (_area: Rect, rects: Rect[]) => (
      counts.colors++,
      rects.map((_r, i) => {
        const { name } = o.cells[i]!
        const rgb = counts.colors <= (o.unpainted ?? 0) ? GREEN : o.cells[i]!.rgb
        return { rgb, top: o.foreign?.includes(name) ? OTHER : o.hover?.includes(name) && overBoard() ? TIP : H }
      })
    ),
  }
  const details: string[] = []
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: (t) => details.push(t) })
  return { ui, state, counts, moves, details }
}

test('доска при печати: все выделенные видны и зелёные — курсор не трогается, закрытые подсказкой невыделенные не мешают', async () => {
  const f = fakeBoard({ pcs: 2, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: GREEN_SELECTED }, { name: 'C', rgb: GREEN }], hover: ['C'] })
  await f.ui.attach()
  assert.deepEqual(await f.ui.boardForPrint(2), { selected: [{ name: 'A', state: 'green' }, { name: 'B', state: 'green' }], covered: 0 })
  assert.deepEqual(f.moves, [], 'курсор остался в середине экрана: следующий его ход — щелчок по Print')
  assert.equal(f.counts.colors, 1, 'один снимок')
})

test('доска при печати: подсказка под курсором закрыла выделенную ячейку — второй взгляд: курсор к Print (листать не придётся), снимок заново', async () => {
  const f = fakeBoard({ pcs: 2, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: GREEN_SELECTED }, { name: 'C', rgb: GREEN }], hover: ['B'] })
  await f.ui.attach()
  assert.deepEqual(await f.ui.boardForPrint(2), { selected: [{ name: 'A', state: 'green' }, { name: 'B', state: 'green' }], covered: 0 })
  assert.deepEqual(f.moves, ['552,20'], 'один ход — к стрелке Print, куда курсору и так идти')
  // первый взгляд, тот же чуть позже (вдруг не дорисовано) и второй — с курсором у Print
  assert.equal(f.counts.colors, 3)
  assert.ok(f.details.some((d) => /второй взгляд \(курсор — у Print\): выделено 2/.test(d)))
})

test('доска при печати: Betsy не успел дорисовать доску, когда его вывели вперёд, — снимок повторяется; ни мыши, ни нового списка ячеек', async () => {
  const f = fakeBoard({ pcs: 1, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: GREEN }], unpainted: 1, survey: true, keyed: true })
  await f.ui.prepare(() => false)
  assert.deepEqual(await f.ui.boardForPrint(1), { selected: [{ name: 'A', state: 'green' }], covered: 0 })
  assert.deepEqual([f.counts.colors, f.counts.cells, f.moves.length], [2, 1, 0])
})

test('доска при печати: выделенная не зелёная — печати не будет, и второй взгляд этого не меняет', async () => {
  const f = fakeBoard({ pcs: 2, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: YELLOW_SELECTED }] })
  await f.ui.attach()
  const board = await f.ui.boardForPrint(2)
  assert.deepEqual(board.selected, [{ name: 'A', state: 'green' }, { name: 'B', state: 'yellow' }])
  assert.deepEqual(checkBoard(2, board).filter((c) => !c.ok).map((c) => c.msg.code), ['betsyPrint.check.green'])
})

test('ячейки, закрытые другим окном: все выделенные найдены — не в счёт; найдены не все — в счёт (печать и слежение)', async () => {
  const cells = [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: GREEN_SELECTED }, { name: 'C', rgb: GREEN }, { name: 'D', rgb: GREEN }]
  const all = fakeBoard({ pcs: 2, cells, foreign: ['C', 'D'] })
  await all.ui.attach()
  assert.equal((await all.ui.visibleBoard(2)).covered, 0, 'окно программы поверх чужих ячеек — не «доска закрыта»')
  assert.deepEqual(checkBoard(2, await all.ui.boardForPrint(2)).filter((c) => !c.ok), [])
  assert.deepEqual(all.moves, [], 'слежение и чистый первый взгляд мышь не трогают')

  const hidden = fakeBoard({ pcs: 2, cells, foreign: ['B', 'D'] })
  await hidden.ui.attach()
  const seen = await hidden.ui.visibleBoard(2)
  assert.deepEqual([seen.selected.length, seen.covered], [1, 2], 'выделенная может быть под окном: закрытые — в счёт')
  assert.deepEqual(checkBoard(2, seen).filter((c) => !c.ok).map((c) => c.msg.code), ['betsyPrint.check.covered', 'betsyPrint.check.cells'])
})

test('обзор окна Betsy: строка состояния, доска и кнопка Print — одним обходом; драйвер без обзора — поиском, как прежде', async () => {
  const cells = [{ name: 'A', rgb: GREEN_SELECTED }]
  const quick = fakeBoard({ pcs: 1, cells, survey: true })
  await quick.ui.attach()
  assert.deepEqual(await quick.ui.selection(), { pcs: 1, text: 'Total(s) of selected part(s) -> Pcs: 1   L: 1 m' })
  assert.equal((await quick.ui.boardForPrint(1)).selected.length, 1)
  assert.deepEqual(await quick.ui['menu'].printArrow(), [552, 20])
  assert.deepEqual(quick.counts.seeks, ['обзор'], 'ни одного отдельного поиска')

  const slow = fakeBoard({ pcs: 1, cells })
  await slow.ui.attach()
  assert.equal((await slow.ui.selection())?.pcs, 1)
  assert.equal((await slow.ui.boardForPrint(1)).selected.length, 1)
  assert.deepEqual(await slow.ui['menu'].printArrow(), [552, 20])
  assert.deepEqual(slow.counts.seeks, ['StatusBar', 'Text', 'ppcGridControl', 'Print'])
})

test('кнопка Print и доска ищутся один раз на окно Betsy; место кнопки читается заново после attach', async () => {
  const f = fakeBoard({ pcs: 1, cells: [{ name: 'A', rgb: GREEN_SELECTED }], survey: true })
  await f.ui.attach()
  const menu = f.ui['menu']
  await menu.printArrow()
  await menu.printArrow()
  assert.equal(f.counts.rects, 1, 'пока идёт печать, место кнопки не перечитывается')
  await f.ui.attach()
  await menu.printArrow()
  assert.equal(f.counts.rects, 2, 'окно могли развернуть или сдвинуть: место — заново')
  await f.ui.boardForPrint(1)
  await f.ui.boardForPrint(1)
  assert.deepEqual(f.counts.seeks, ['обзор'], 'ни кнопка, ни доска заново не ищутся')
  // драйвер забыл элементы (долгое слежение) — всё ищется заново
  await f.ui.forget()
  await f.ui.boardForPrint(1)
  assert.deepEqual(f.counts.seeks, ['обзор', 'обзор'])
})

test('заранее (запасной запуск): окно, строка состояния, кнопка Print и ячейки доски — до подтверждения, только чтением; страница доски та же — печать берёт их', async () => {
  const f = fakeBoard({ pcs: 2, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: GREEN_SELECTED }], survey: true, keyed: true })
  await f.ui.prepare(() => false)
  assert.deepEqual([f.counts.cells, f.counts.colors, f.moves.length], [1, 0, 0], 'ячейки прочитаны, ни снимка, ни мыши')
  assert.ok(f.details.some((d) => /^доска заранее: ячеек 2/.test(d)))
  // запись подтверждена: окно то же, доску не листали
  await f.ui.attach()
  assert.equal((await f.ui.selection())?.pcs, 2)
  assert.equal((await f.ui.boardForPrint(2)).selected.length, 2)
  assert.deepEqual([f.counts.cells, f.counts.colors], [1, 1], 'список ячеек — найденный заранее, цвета — свежие')
  assert.deepEqual(f.counts.seeks, ['обзор'])
  assert.deepEqual(f.moves, [])

  // оператор пролистал доску, пока читал вопрос: ячейки читаются заново
  const scrolled = fakeBoard({ pcs: 1, cells: [{ name: 'A', rgb: GREEN_SELECTED }], survey: true, keyed: true })
  await scrolled.ui.prepare(() => false)
  scrolled.state.top = 3
  assert.equal((await scrolled.ui.boardForPrint(1)).selected.length, 1)
  assert.equal(scrolled.counts.cells, 2)

  // окно сдвинули: места другие — тоже заново
  const moved = fakeBoard({ pcs: 1, cells: [{ name: 'A', rgb: GREEN_SELECTED }], survey: true, keyed: true })
  await moved.ui.prepare(() => false)
  moved.state.moved = 40
  await moved.ui.boardForPrint(1)
  assert.equal(moved.counts.cells, 2)

  // найденному заранее не верим на слово: «не все зелёные» перепроверяется по свежему списку ячеек
  const doubt = fakeBoard({ pcs: 2, cells: [{ name: 'A', rgb: GREEN_SELECTED }, { name: 'B', rgb: YELLOW_SELECTED }], survey: true, keyed: true })
  await doubt.ui.prepare(() => false)
  assert.equal((await doubt.ui.boardForPrint(2)).selected.length, 2)
  assert.equal(doubt.counts.cells, 2)

  // запись подтверждена раньше, чем подготовка началась: она ничего не делает — всё сделает печать
  const late = fakeBoard({ pcs: 1, cells: [{ name: 'A', rgb: GREEN_SELECTED }], survey: true, keyed: true })
  await late.ui.prepare(() => true)
  assert.deepEqual([late.counts.seeks.length, late.counts.cells], [0, 0])
})

/**
 * Подделка доски, которая листается: `rows` строк, видно 4; `colour(row)` — цвет ячейки строки. Betsy отвечает
 * драйверу новой страницей сразу, а рисует её через `lag` мс. `tip` — подсказка, которая касается 4-й видимой ячейки
 * (меньше половины, середина видна) с первого запроса к доске и до ухода курсора (`move`) или до щелчка (`click`).
 * `odd` — столько колонок ячеек с цветом не из палитры; `bars` — драйвер видит кнопки полос прокрутки отдельно.
 */
function pagingBoard(o: { rows: number; colour: (row: number) => readonly number[]; cursor: [number, number]; lag?: number; tip?: 'move' | 'click'; odd?: number; bars?: 'live' | 'frozen' }) {
  const [view, H] = [4, 7]
  const main = { h: H, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const grid: Rect = [0, 80, 400, 200]
  const pageDown: Rect = [382, 140, 398, 196]
  const pageUp: Rect = [382, 84, 398, 120]
  const within = (r: Rect, x: number, y: number) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]
  const element = (id: number, type: string, name: string, rect: Rect, aid = '') => ({ id, type, name, aid, rect })
  const state = { top: 0, painted: 0, scrolledAt: 0, tip: false, asked: false, cursor: o.cursor }
  const moves: string[] = []
  const details: string[] = []
  const settle = () => {
    if (state.painted !== state.top && Date.now() >= state.scrolledAt + (o.lag ?? 0)) state.painted = state.top
  }
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main, ...(state.tip ? [{ h: 9, pid: 1, title: '', cls: 'Tooltip', rect: [100, 171, 500, 260] as Rect }] : [])],
    root: async () => 1,
    foreground: async () => true,
    move: async (x: number, y: number) => {
      state.cursor = [x, y]
      moves.push(`${x},${y}`)
      if (o.tip === 'move') state.tip = false
    },
    cursor: async () => state.cursor,
    rect: async (id: number) => (id === 2 ? grid : ([500, 10, 560, 30] as Rect)),
    texts: async () => {
      settle()
      // к первому запросу к доске подсказка того, что под курсором, уже видна
      if (o.tip && !state.asked) state.tip = true
      state.asked = true
      return { name: '', value: null, legacyName: null, legacyValue: null, legacyDescription: null }
    },
    click: async (x: number, y: number) => {
      settle()
      state.tip = false
      if (state.top < o.rows - view && within(pageDown, x, y)) state.top = Math.min(state.top + view, o.rows - view)
      else if (state.top > 0 && within(pageUp, x, y)) state.top = Math.max(state.top - view, 0)
      state.scrolledAt = Date.now()
    },
    find: async (_root: unknown, q: { type?: string; aid?: string; name?: string; windowed?: boolean }) => {
      settle()
      if (q.windowed && !q.type) return []
      if (q.aid === 'ppcGridControl') return [element(2, 'Table', '', grid, 'ppcGridControl')]
      if (q.name === 'Print') return [element(3, 'MenuItem', 'Print', [500, 10, 560, 30])]
      // ключ страницы: «замёрзший» не меняется, сколько доску ни листай
      if (q.type === 'DataItem') return o.bars ? [element(9, 'DataItem', `Element row ${o.bars === 'live' ? state.top : 0}`, [100, 100, 180, 120])] : []
      const down = state.top < o.rows - view ? [element(4, 'Button', 'Page Down', pageDown)] : []
      const up = state.top > 0 ? [element(5, 'Button', 'Page Up', pageUp)] : []
      if (q.type === 'Button' && !q.name) return o.bars ? [element(10, 'Button', 'Line Up', [382, 80, 398, 84]), ...up, ...down] : []
      return q.name === 'Page Down' ? down : q.name === 'Page Up' ? up : []
    },
    cells: async () => (
      settle(),
      Array.from({ length: view }, (_, i) => [
        { name: `12/2/2026 row ${state.top + i}`, rect: [100, 100 + i * 20, 180, 120 + i * 20] as Rect },
        ...Array.from({ length: o.odd ?? 0 }, (_, c) => ({ name: `W${c} row ${state.top + i}`, rect: [190 + c * 20, 100 + i * 20, 208 + c * 20, 120 + i * 20] as Rect })),
      ]).flat()
    ),
    colors: async (_area: Rect, rects: Rect[]) => (
      settle(),
      rects.map((r) => {
        const pos = (r[1] - 103) / 20
        // подсказка касается 4-й видимой ячейки: её цвет берёт верх, а середина ячейки — всё ещё окно Betsy
        if (r[0] > 185) return { rgb: [200, 220, 240], top: H }
        return { rgb: state.tip && pos === 3 ? [255, 255, 225] : o.colour(state.painted + pos), top: H }
      })
    ),
  }
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: (t) => details.push(t) })
  const rowOf = (name: string) => Number(/row (\d+)/.exec(name)![1])
  const read = async (pcs: number) => {
    await ui.attach()
    const board = await ui.boardForPrint(pcs)
    return { rows: board.selected.map((c) => `${rowOf(c.name)}:${c.state}`).sort((a, b) => parseInt(a) - parseInt(b)), failed: checkBoard(pcs, board).filter((c) => !c.ok).map((c) => c.msg.code) }
  }
  return { read, state, moves, details }
}

test('листание: подсказка касалась ячейки и ушла, когда курсор пошёл к полосе прокрутки, — старая картинка не достаётся новой странице', async () => {
  // строки 0–3 выделены зелёные (видны), 8–11 — выделены жёлтые (через две страницы); Pcs = 8
  const colour = (row: number) => (row <= 3 ? GREEN_SELECTED : row >= 8 ? YELLOW_SELECTED : GREEN)
  const all = ['0:green', '1:green', '2:green', '3:green', '8:yellow', '9:yellow', '10:yellow', '11:yellow']
  for (const tip of ['move', 'click'] as const) {
    const b = pagingBoard({ rows: 12, colour, cursor: [600, 300], lag: 700, tip })
    const r = await b.read(8)
    assert.deepEqual(r.rows, all, `подсказка до ${tip}: жёлтые строки 8–11 найдены, а не приняты зелёными 4–7`)
    assert.deepEqual(r.failed, ['betsyPrint.check.green'])
    assert.equal(b.state.top, 0, 'доска — где была')
  }
})

test('курсор при листании: ячейки с неузнанным цветом не уводят его к Print — из середины сразу к полосе прокрутки', async () => {
  for (const odd of [0, 2]) {
    const b = pagingBoard({ rows: 8, colour: () => GREEN_SELECTED, cursor: [200, 140], odd })
    const r = await b.read(8)
    assert.deepEqual(r.failed, [])
    assert.equal(b.moves[0], '390,192', `неузнанных колонок ${odd}: первый ход — к кнопке Page Down`)
    assert.ok(b.moves.every((m) => m.startsWith('390,')), `к Print курсор не ходит: ${b.moves.join(' ')}`)
  }
})

test('доска возвращается на место: по ключу страницы, если он страницы различает; не различает или его нет — по именам ячеек', async () => {
  const colour = (row: number) => (row <= 3 || row >= 8 ? GREEN_SELECTED : GREEN)
  for (const bars of [undefined, 'live', 'frozen'] as const) {
    const b = pagingBoard({ rows: 12, colour, cursor: [600, 300], bars })
    const started = Date.now()
    const r = await b.read(8)
    assert.deepEqual(r.failed, [], String(bars))
    assert.equal(b.state.top, 0, `${bars}: доска — где была`)
    assert.ok(!b.details.some((d) => /не вернулась/.test(d)), String(bars))
    assert.ok(Date.now() - started < 15_000, `${bars}: без ожидания прокрутки, которой уже не будет`)
  }
})

test('строка состояния: имя из запомненного обзора — не живой текст; «Pcs» нет — обзор заново, без отдельных поисков', async () => {
  const main = { h: 7, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const bar = { id: 5, type: 'StatusBar', name: '', aid: '', rect: [0, 570, 800, 600] as Rect }
  let live = 'Total(s) of selected part(s) -> Pcs: 5'
  const seeks: string[] = []
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main],
    root: async () => 1,
    texts: async () => (seeks.push('texts'), { name: live, value: null, legacyName: null, legacyValue: null, legacyDescription: null, rect: [10, 575, 400, 595] }),
    find: async (_r: unknown, q: { type?: string; windowed?: boolean }) => {
      if (q.windowed && !q.type) return (seeks.push('обзор'), [bar, { id: 6, type: 'Text', name: live, aid: '', rect: [10, 575, 400, 595] as Rect }])
      seeks.push(q.type ?? '?')
      return q.type === 'StatusBar' ? [bar] : []
    },
  }
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: () => undefined })
  await ui.attach()
  assert.equal((await ui.selection())?.pcs, 5)
  // выделение снято: «Pcs» в строке состояния больше нет
  live = 'Ready'
  seeks.length = 0
  assert.equal(await ui.selection(), null, 'имя из обзора не принимается за живой текст')
  assert.deepEqual(seeks, ['texts', 'texts', 'обзор', 'texts'], 'запомненный текст, затем обзор заново — и без поиска строки состояния')
  seeks.length = 0
  assert.equal(await ui.selection(), null)
  assert.deepEqual(seeks, ['texts', 'обзор', 'texts'], 'каждая следующая проверка — обзор, а не обзор и два поиска')
})

test('кнопка Print: из одноимённых берётся видимая; скрытая из обзора не срывает печать', async () => {
  const main = { h: 7, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const hidden = { id: 30, type: 'MenuItem', name: 'Print', aid: '', rect: [0, 0, 0, 0] as Rect }
  const visible = { id: 31, type: 'MenuItem', name: 'Print', aid: '', rect: [500, 10, 560, 30] as Rect }
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main],
    root: async () => 1,
    rect: async (id: number) => (id === 30 ? hidden.rect : visible.rect),
    find: async (_r: unknown, q: { name?: string; type?: string; windowed?: boolean }) => (q.windowed && !q.type ? [hidden] : q.name === 'Print' ? [visible] : []),
  }
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: () => undefined })
  await ui.attach()
  assert.deepEqual(await ui['menu'].printArrow(), [552, 20])
})

test('первый щелчок по Print: подсказка ячейки под курсором — не меню, пункты в ней не ищутся', async () => {
  const main = { h: 7, pid: 1, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] as Rect }
  const TIP = { h: 9, pid: 1, title: '', cls: 'Tooltip', rect: [210, 150, 380, 190] as Rect }
  const MENU = { h: 20, pid: 1, title: '', cls: 'Popup', rect: [480, 30, 700, 300] as Rect }
  const state = { tip: true, menu: false }
  let early = 0
  const driver = {
    alive: true,
    findWindows: async () => [main],
    windows: async () => [main, ...(state.tip ? [TIP] : []), ...(state.menu ? [MENU] : [])],
    root: async (h: number) => h,
    move: async () => void (state.tip = false),
    click: async () => void (state.menu = true),
    rect: async () => [500, 10, 560, 30] as Rect,
    find: async (roots: number | number[], q: { type?: string; name?: string; windowed?: boolean }) => {
      if (q.windowed && !q.type) return []
      if (q.name === 'Print') return [{ id: 3, type: 'MenuItem', name: 'Print', aid: '', rect: [500, 10, 560, 30] as Rect }]
      if (q.name !== 'Label-Layout') return []
      if (!state.menu) early++
      return state.menu && [roots].flat().includes(MENU.h) ? [{ id: 30, type: 'MenuItem', name: 'Label-Layout', aid: '', rect: [490, 40, 690, 60] as Rect }] : []
    },
  }
  const ui = new BetsyUi(driver as unknown as WinDriver, { step: () => undefined, detail: () => undefined })
  await ui.attach()
  assert.equal((await ui['menu'].openPrint()).name, 'Label-Layout')
  assert.equal(early, 0, 'до щелчка меню не ищется в окне подсказки (иначе — треть секунды ожидания)')
})

test('клиент драйвера окон: связь каналом (stdin не нужен), ход запуска, ответ по номеру, клавиши, события, ошибки', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-driver-'))
  const script = path.join(dir, 'fake-driver.mjs')
  fs.writeFileSync(
    script,
    [
      "import net from 'node:net'",
      "import readline from 'node:readline'",
      "process.stdout.write('loaded\\n')",
      "const socket = net.connect(process.argv[process.argv.indexOf('-Pipe') + 1])",
      'const send = (o) => socket.write(JSON.stringify(o) + "\\n")',
      "readline.createInterface({ input: socket }).on('line', (line) => {",
      '  const q = JSON.parse(line)',
      "  if (q.op === 'ping') send({ id: q.id, ok: true, result: true })",
      "  else if (q.op === 'windows') send({ id: q.id, ok: true, result: [{ h: 7, pid: q.pid, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] }] })",
      "  else if (q.op === 'keys') send({ id: q.id, ok: true, result: q.vk })",
      "  else if (q.op === 'type') send({ id: q.id, ok: true, result: q.text })",
      "  else if (q.op === 'hold') send({ id: q.id, ok: true, result: true, events: q.on ? ['escape'] : [] })",
      "  else if (q.op === 'texts') send({ id: q.id, ok: false, error: 'ArgumentException: element gone' })",
      "  else if (q.op === 'reset') process.exit(3)",
      '})',
    ].join('\n'),
  )
  const lines: string[] = []
  const driver = await WinDriver.start({ launch: { command: process.execPath, args: [script] }, log: (line) => lines.push(line) })
  assert.equal(lines[0], 'loaded')
  assert.match(lines[1] ?? '', /^ping \d+ ms$/, 'связь проверена сразу после подключения')
  assert.equal(driver.alive, true)
  assert.deepEqual(await driver.windows(42), [{ h: 7, pid: 42, title: 'BETSY.NET', cls: 'WindowsForms10', rect: [0, 0, 800, 600] }])
  assert.deepEqual(await (driver.press('control', 'a') as Promise<unknown>), [0x11, 0x41], 'Ctrl+A — виртуальными кодами')
  assert.equal(await (driver.type('C:\\Rapoarte\\Fișă (2).docx') as Promise<unknown>), 'C:\\Rapoarte\\Fișă (2).docx', 'текст — как есть')
  const events: string[] = []
  driver.onEvent = (event) => events.push(event)
  await driver.hold(true)
  assert.deepEqual(events, ['escape'], 'Esc оператора — событием с ответом')
  await assert.rejects(driver.texts(1), (e) => e instanceof WinDriverError && /element gone/.test(e.message))
  await assert.rejects(driver.call('silent', {}, 200), (e) => e instanceof WinDriverError && /no answer/.test(e.message))
  await assert.rejects(driver.reset(), WinDriverError)
  assert.equal(driver.alive, false)
  driver.close()

  // драйвер не запустился (ошибка компиляции): причина — первая строка его ошибки
  const broken = path.join(dir, 'broken-driver.mjs')
  fs.writeFileSync(broken, "process.stdout.write('compiling\\n'); process.stderr.write('Add-Type : error CS0246: Somasync\\nAt line 7\\n'); process.exit(1)")
  await assert.rejects(WinDriver.start({ launch: { command: process.execPath, args: [broken] } }), (e) => e instanceof MessageError && e.msg.code === 'betsyPrint.driver' && e.msg.params?.error === 'Add-Type : error CS0246: Somasync')
})

test('отмена печати: между шагами — без шаблона и «Print label», окна убраны, связь закрыта', async () => {
  const cancelled = await print(true, {}, 'program')
  assert.ok(cancelled.error instanceof CancelledError)
  assert.deepEqual(cancelled.calls, ['hold', 'center', 'attach', 'preflight', 'focus', 'board', 'reinforcement', 'closePopups', 'center', 'release', 'close'])
  assert.equal(fs.existsSync(cancelled.dir), false)

  // Esc оператора — та же отмена, в журнале — кто отменил
  const escaped = await print(true, {}, 'escape')
  assert.ok(escaped.error instanceof CancelledError)
  assert.deepEqual(escaped.calls.slice(-4), ['closePopups', 'center', 'release', 'close'])
  assert.ok(!escaped.calls.some((c) => c.startsWith('template:')))
  assert.match(escaped.text, /Esc — запись отменена оператором/)

  // запуск драйвера не дожидается: отмена раньше — поднятая позже связь закрывается
  const cancel = new AbortController()
  let late: (desk: BetsyDesk) => void = () => undefined
  const { desk, calls } = fakeDesk()
  const printer = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30, signatures: { inspector: '', atelier: '' }, lab: '', labSignature: '' }, new RunReport(new MemorySink(), 'betsy-print', true), 'stamp', cancel.signal, () => new Promise((resolve) => (late = resolve)))
  const run = printer.run()
  cancel.abort()
  await assert.rejects(run, CancelledError)
  late(desk)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls, ['close'])
})

test('сторож шагов: Betsy завис на шаге — печать остановлена с именем шага, окна убраны', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const { desk, calls } = fakeDesk()
  desk.report = () => new Promise(() => undefined)
  const report = new RunReport(new MemorySink(), 'betsy-print', true)
  const run = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30, signatures: { inspector: '', atelier: '' }, lab: '', labSignature: '' }, report, 'stamp', undefined, async () => desk).run()
  for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r))
  t.mock.timers.tick(89_000)
  for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r))
  assert.ok(!calls.includes('close'), 'срок шага ещё не вышел')
  t.mock.timers.tick(2_000)
  await assert.rejects(run, (e) => e instanceof MessageError && e.msg.code === 'betsyPrint.timeout' && e.msg.params?.seconds === 90 && (e.msg.params?.step as { code: string }).code === 'betsyPrint.step.reinforcement')
  assert.deepEqual(calls.slice(-4), ['closePopups', 'center', 'release', 'close'])
})

test('отмена: сигнал из stdin движка, итог «Отменено»', async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const signal = cancelSignal(input)
  input.write('noise\n')
  await new Promise((r) => setImmediate(r))
  assert.equal(signal.aborted, false)
  input.write(`${ENGINE_CANCEL}\n`)
  await new Promise((r) => setImmediate(r))
  assert.equal(signal.aborted, true)
  assert.equal(runOutcome(null, ENGINE_EXIT.cancelled), 'cancelled')
  assert.equal(isCancellable('betsyPrint'), true)
  assert.equal(isCancellable('write'), false)
  assert.equal(isCancellable(null), false)
})

test('«Запись» нажата ещё раз: отмена один раз, пока прогон завершается; без прогона — нечего отменять', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  let cancels = 0
  const runner = { cancel: () => (cancels++, true) }
  const sync = new SyncService({ getSnapshot: () => DEFAULT_SETTINGS } as never, { event: () => undefined } as never, runner as never)
  assert.deepEqual(sync.cancelWrite(), { ok: false })
  sync['patch']({ busy: 'write' })
  assert.deepEqual(sync.cancelWrite(), { ok: false }, 'синхронизацию цеха «Запись» не отменяет')
  sync['patch']({ busy: 'betsyPrint' })
  assert.deepEqual(sync.cancelWrite(), { ok: true })
  assert.deepEqual(sync.cancelWrite(), { ok: true })
  assert.equal(cancels, 1)
  assert.equal(sync.getSnapshot().cancelling, true)
})

test('штрихкоды фиши — по возрастанию серии, без серии — в конце; без DoP — предупреждение', () => {
  const report = new RunReport(new MemorySink(), 'betsy-print', true)
  report.summary.print = { element: 'PO08-TIP1', serie: '1021:1023', kind: 'armat', pcs: 4, template: '', file: null, failed: [], passed: 22, signed: null, dops: [], lab: null }
  const printer = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30, signatures: { inspector: '', atelier: '' }, lab: '', labSignature: '' }, report, 'stamp')
  printer['recordDops']([
    { serie: 1023, dop: 700003 },
    { serie: null, dop: 700009 },
    { serie: 98, dop: 700001 },
    { serie: 1021, dop: 700002 },
    { serie: 1022, dop: null },
  ])
  assert.deepEqual(report.summary.print.dops, [
    { serie: 98, dop: 700001 },
    { serie: 1021, dop: 700002 },
    { serie: 1023, dop: 700003 },
    { serie: null, dop: 700009 },
  ])
  assert.deepEqual(report.summary.warnings.map((w) => w.code), ['betsyPrint.dopMissing'])
})

/** Контроль качества с директорией фиш и таблицей лаборатории, `process.platform` как в Windows (печать из Betsy только там). */
async function printingSync(runner: object, events: Array<{ code: string; params?: Record<string, unknown> }> = []) {
  const { SyncService } = await import('../src/host/SyncService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-print-'))
  const lab = path.join(dir, 'Laborator.xlsx')
  fs.writeFileSync(lab, '')
  const settings = parseSettings({ workplace: 'calitate', desks: { calitate: { target: 'local', files: { local: lab } } }, betsy: { dirs: { local: dir } } })
  const journal = { event: (_l: string, msg: { code: string; params?: Record<string, unknown> }) => events.push(msg), beginRun: () => ({ id: 1 }), finishRun: () => undefined }
  const sync = new SyncService({ getSnapshot: () => settings } as never, journal as never, runner as never)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  return { sync, dir, restore: () => Object.defineProperty(process, 'platform', platform) }
}

test('«Запись» во время другого прогона — первая в очереди: начинается сразу после него, другие прогоны ждут её', async () => {
  const started: string[][] = []
  const runner = { runJson: async (args: string[]) => (started.push(args), { code: ENGINE_EXIT.ok, err: '', json: null }) }
  const events: Array<{ code: string; params?: Record<string, unknown> }> = []
  const { sync, dir, restore } = await printingSync(runner, events)
  let yields = 0
  sync.yieldToWrite = () => void yields++
  try {
    // идёт прогон слежения
    sync['patch']({ busy: 'first' })
    const write = sync.writeBetsy()
    await new Promise((r) => setImmediate(r))
    assert.equal(sync.getSnapshot().queued, 'betsyPrint')
    assert.equal(yields, 1, 'слежение уступает сразу, как «Запись» нажата')
    assert.deepEqual(events.map((e) => e.code), ['event.writeQueued'])
    assert.deepEqual(events[0]!.params, { write: { code: 'trigger.betsyPrint' }, what: { code: 'trigger.first' } })
    // пока «Запись» ждёт, другой прогон не начинается
    assert.deepEqual(await sync.action('plan'), { ok: false, error: { code: 'event.busy', params: { what: { code: 'trigger.betsyPrint' } } } })
    assert.equal(await sync.bridge(async () => assert.fail('мост ждёт «Записи»')), null)
    assert.deepEqual(started, [])
    // прогон слежения закончился — «Запись» начинается сразу
    sync['patch']({ busy: null })
    assert.deepEqual(await write, { ok: true })
    assert.deepEqual(started, [['--print', '--apply', dir, path.join(dir, 'Laborator.xlsx')]])
    assert.equal(sync.getSnapshot().queued, null)
    assert.equal(sync.getSnapshot().busy, null)
  } finally {
    restore()
  }
})

test('«Запись» в очереди отменена — не начинается; свободно — начинается сразу, без очереди', async () => {
  const started: string[][] = []
  const runner = { runJson: async (args: string[]) => (started.push(args), { code: ENGINE_EXIT.ok, err: '', json: null }), cancel: () => assert.fail('прогон слежения не обрывается') }
  const events: Array<{ code: string }> = []
  const { sync, restore } = await printingSync(runner, events)
  try {
    sync['patch']({ busy: 'changed' })
    const write = sync.writeBetsy()
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(sync.cancelWrite(), { ok: true })
    assert.equal(sync.getSnapshot().queued, null)
    assert.deepEqual(await write, { ok: false, error: { code: 'run.cancelled', params: { trigger: { code: 'trigger.betsyPrint' } } } })
    sync['patch']({ busy: null })
    assert.deepEqual(started, [])
    assert.deepEqual(events.map((e) => e.code), ['event.writeQueued', 'run.cancelled'])
    assert.deepEqual(await sync.writeBetsy(), { ok: true })
    assert.equal(started.length, 1)
    assert.deepEqual(events.map((e) => e.code), ['event.writeQueued', 'run.cancelled'], 'без очереди — без события')
  } finally {
    restore()
  }
})

test('слежение уступает «Записи»: идущая проверка Betsy прерывается, новые не начинаются, пока «Запись» ждёт или идёт', async () => {
  const { ConsumWatcher } = await import('../src/host/ConsumWatcher')
  const state = { ...DEFAULT_SETTINGS, workplace: 'calitate' as const, intervalSec: 60 }
  const settings = { getSnapshot: () => state, update: (patch: object) => Object.assign(state, patch) }
  const run = { status: 'idle', busy: null as string | null, queued: null as string | null }
  const sync = { setWatch: (patch: object) => Object.assign(run, patch), getSnapshot: () => run }
  const calls: string[] = []
  let release = () => undefined as void
  const betsy = {
    start: async () => (calls.push('start'), null),
    tick: () => (calls.push('tick'), new Promise<void>((r) => (release = r))),
    forgetReported: () => void calls.push('forget'),
    interrupt: () => (calls.push('interrupt'), release()),
    stop: () => void calls.push('stop'),
  }
  const watcher = new ConsumWatcher(settings as never, { event: () => undefined } as never, sync as never, { betsy })
  watcher.yieldToWrite()
  await watcher.start()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls, ['start', 'tick'])
  // «Запись» нажата посреди проверки — проверка прерывается
  run.queued = 'betsyPrint'
  watcher.yieldToWrite()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls, ['start', 'tick', 'interrupt'])
  // ждёт очереди или идёт — проверка (журнал очищен) Betsy не трогает
  watcher.journalCleared()
  await new Promise((r) => setTimeout(r, 10))
  run.queued = null
  run.busy = 'betsyPrint'
  watcher.wake()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls, ['start', 'tick', 'interrupt', 'forget'])
  // «Запись» закончилась — проверки снова идут
  run.busy = null
  watcher.wake()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls, ['start', 'tick', 'interrupt', 'forget', 'tick'])
  release()
  watcher.stop()
})

test('просмотр Betsy: прерванная «Записью» проверка закрывает драйвер и ничего не сообщает; без проверки — драйвер остаётся', async () => {
  const { BetsyObserver } = await import('../src/host/BetsyObserver')
  const events: string[] = []
  const observer = new BetsyObserver({ event: (_l: string, msg: { code: string }) => events.push(msg.code) } as never)
  let closed = 0
  let drop: (e: Error) => void = () => undefined
  const ui = {
    forget: async () => undefined,
    attach: async () => ({ title: 'Betsy' }),
    // строка состояния не отвечает: Betsy занята
    selection: () => new Promise((_r, reject) => (drop = reject)),
    close: () => (closed++, drop(new WinDriverError('driver closed'))),
  }
  observer['ui'] = ui as never
  observer.interrupt()
  assert.equal(closed, 0, 'проверки нет — драйвер не закрывается')
  const tick = observer.tick()
  await new Promise((r) => setImmediate(r))
  observer.interrupt()
  await tick
  assert.equal(closed, 1)
  assert.equal(observer['ui'], null)
  assert.deepEqual(events, ['betsyPrint.watchFound'], 'обрыв — не ошибка: в журнале только найденное окно')
})

test('действия «Расширенных» у качества: чего у рабочего места нет или таблица не задана — в журнал, движок не запускается, окно не убирается', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  const cases = [
    ['write', 'warn', 'event.noRun'],
    // миграции у качества нет: таблицу лаборатории программа читает как есть
    ['migrate-plan', 'warn', 'event.noRun'],
    ['migrate-write', 'warn', 'event.noRun'],
    // таблица лаборатории не задана: читать нечего
    ['plan', 'err', 'event.missingFiles'],
  ] as const
  for (const [name, level, code] of cases) {
    const events: Array<{ level: string; code: string }> = []
    const journal = { event: (l: string, msg: { code: string }) => events.push({ level: l, code: msg.code }) }
    const runner = { runJson: () => assert.fail('движок не должен запускаться') }
    let asides = 0
    const sync = new SyncService({ getSnapshot: () => ({ ...DEFAULT_SETTINGS, workplace: 'calitate' }) } as never, journal as never, runner as never, { stepAside: () => (asides++, () => undefined) })
    const r = await sync.action(name)
    assert.deepEqual([r.ok, r.error?.code], [false, code], name)
    assert.deepEqual(events, [{ level, code }])
    assert.equal(asides, 0)
  }
})

test('качество: «Прочитать таблицу» и откат — с таблицей лаборатории (.xls тоже), подпись — лаборанта; окно не убирается', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
  const lab = path.join(dir, 'Laborator.xls')
  fs.writeFileSync(lab, '')
  const settings = parseSettings({ workplace: 'calitate', desks: { calitate: { target: 'local', files: { local: lab } } }, signatures: { calitate: '/sig/calitate.png', laborator: '/sig/laborator.png' } })
  const launches: Array<{ args: string[]; env: Record<string, string> }> = []
  const runner = { runJson: async (args: string[], env: Record<string, string>) => (launches.push({ args, env }), { code: ENGINE_EXIT.ok, err: '', json: null }) }
  const triggers: string[] = []
  const journal = { event: () => undefined, beginRun: (trigger: string) => (triggers.push(trigger), { id: 1 }), finishRun: () => undefined }
  const sync = new SyncService({ getSnapshot: () => settings } as never, journal as never, runner as never, { stepAside: () => assert.fail('окна Betsy не нужны') })
  assert.deepEqual(await sync.action('plan'), { ok: true })
  assert.deepEqual(await sync.restore('2026-11-15T10-00-00-000Z'), { ok: true })
  assert.deepEqual(launches.map((l) => l.args), [
    ['--laborator', '--read', lab],
    ['--restore', '2026-11-15T10-00-00-000Z', '--laborator', lab],
  ])
  assert.deepEqual(triggers, ['plan', 'restore'])
  assert.equal(launches[0]!.env.SIGNATURE, '/sig/laborator.png', 'в журнал чтения — подпись лаборанта, не технолога')
})

test('печать из Betsy убирает окно сама: на время прогона, возвращает после него; в движок — директория, таблица лаборатории и три подписи', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-print-'))
  const lab = path.join(dir, 'Laborator.xlsx')
  fs.writeFileSync(lab, '')
  const settings = parseSettings({
    workplace: 'calitate',
    desks: { calitate: { target: 'local', files: { local: lab } } },
    betsy: { dirs: { local: dir } },
    signatures: { atelier: '/sig/atelier.png', calitate: '/sig/calitate.png', laborator: '/sig/laborator.png' },
  })
  const steps: string[] = []
  let started: { args: string[]; env: Record<string, string> } | null = null
  const runner = { runJson: async (args: string[], env: Record<string, string>) => ((started = { args, env }), steps.push('engine'), { code: ENGINE_EXIT.ok, err: '', json: null }) }
  const journal = { event: () => undefined, beginRun: () => ({ id: 1 }), finishRun: () => undefined }
  const sync = new SyncService({ getSnapshot: () => settings } as never, journal as never, runner as never, {
    stepAside: () => (steps.push('aside'), () => void steps.push(`back:${sync.getSnapshot().busy}`)),
  })
  // печать работает только в Windows: здесь — как в Windows, окна Betsy подделывает `runner`
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    assert.deepEqual(await sync.writeBetsy(), { ok: true })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
  assert.deepEqual(steps, ['aside', 'engine', 'back:null'])
  assert.deepEqual(started!.args, ['--print', '--apply', dir, lab])
  assert.deepEqual(started!.env, { SIGNATURE: '/sig/calitate.png', SIGNATURE_ATELIER: '/sig/atelier.png', SIGNATURE_LAB: '/sig/laborator.png' })
})

test('параметры и настройки: --print; «Запись» и просмотр Betsy — у качества, у него же таблица лаборатории', () => {
  const o = parseEngineOptions(['--print', '--apply', '/r/Rapoarte'], {})
  assert.equal(o.command, 'betsy-print')
  assert.equal(o.apply, true)
  assert.equal(o.betsyDir, '/r/Rapoarte')
  const s = parseSettings({ workplace: 'calitate', betsy: { dirs: { local: '/out' } }, desks: { calitate: { files: { local: '/t/Laborator.xlsx' } } } })
  assert.deepEqual([canWriteBetsy('calitate'), canWriteBetsy('atelier')], [true, false])
  assert.deepEqual([usesBetsy('calitate'), usesBetsy('atelier')], [true, false])
  assert.equal(betsyDir(s), '/out', 'директория, куда ложится фиша')
  assert.equal(deskFile(s, 'calitate'), '/t/Laborator.xlsx')
  assert.deepEqual(parseSettings({}).betsy, DEFAULT_SETTINGS.betsy)
})

test('журнал очищен во время слежения цеха: «слежение продолжается» и прогон сразу, как при «Старте»; без слежения — ничего', async () => {
  const { ConsumWatcher } = await import('../src/host/ConsumWatcher')
  const state = { ...DEFAULT_SETTINGS, workplace: 'atelier' as const, write: false, intervalSec: 60 }
  const settings = { getSnapshot: () => state, update: (patch: object) => Object.assign(state, patch), consumFiles: () => [], files: () => state.files.local }
  const events: Array<{ code: string; params?: Record<string, unknown> }> = []
  const journal = { event: (_level: string, msg: { code: string; params?: Record<string, unknown> }) => events.push(msg) }
  const run = { status: 'idle', busy: null, pending: [] as string[] }
  const triggers: string[] = []
  const sync = {
    setWatch: (patch: object) => Object.assign(run, patch),
    getSnapshot: () => run,
    readyToRead: async () => null,
    takeOwnWrite: () => false,
    syncOnce: async ({ trigger }: { trigger: string }) => (triggers.push(trigger), { ok: true }),
  }
  const watcher = new ConsumWatcher(settings as never, journal as never, sync as never, {})
  watcher.journalCleared()
  assert.equal(events.length, 0, 'без слежения очистка ничего не запускает')

  await watcher.start()
  assert.deepEqual(triggers, [], '«Старт» не ждёт первого прогона')
  await new Promise((r) => setTimeout(r, 20))
  watcher.journalCleared()
  await new Promise((r) => setTimeout(r, 20))
  watcher.stop()
  assert.deepEqual(triggers, ['first', 'resume'])
  assert.deepEqual(events.map((e) => e.code), ['event.watchStarted', 'event.watchResumed', 'event.watchStopped'])
  assert.deepEqual(events[1]!.params, { mode: { code: 'event.watchMode.dry' }, seconds: 60 })
})

test('«Старт» у качества — просмотр Betsy: начало, первая проверка, конец; не начался — слежения нет', async () => {
  const { ConsumWatcher } = await import('../src/host/ConsumWatcher')
  const state = { ...DEFAULT_SETTINGS, workplace: 'calitate' as const }
  const settings = { getSnapshot: () => state, update: (patch: object) => Object.assign(state, patch), consumFiles: () => [], files: () => state.files.local }
  const events: string[] = []
  const journal = { event: (_level: string, msg: { code: string }) => events.push(msg.code) }
  const run = { status: 'idle', busy: null }
  const sync = { setWatch: (patch: object) => Object.assign(run, patch), getSnapshot: () => run, readyToRead: () => assert.fail('таблицы цеха качеству не нужны') }
  const calls: string[] = []
  let refuse: { code: string } | null = null
  const betsy = { start: async () => (calls.push('start'), refuse as never), tick: async () => void calls.push('tick'), forgetReported: () => void calls.push('forget'), interrupt: () => void calls.push('interrupt'), stop: () => void calls.push('stop') }
  const watcher = new ConsumWatcher(settings as never, journal as never, sync as never, { betsy })

  assert.deepEqual(await watcher.start(), { ok: true })
  assert.equal(run.status, 'watching')
  assert.deepEqual(calls, ['start'], '«Старт» не ждёт первой проверки')
  await new Promise((r) => setTimeout(r, 20))
  // журнал очищен: слежение продолжается и сразу снова смотрит Betsy, не дожидаясь таймера
  watcher.journalCleared()
  await new Promise((r) => setTimeout(r, 20))
  watcher.stop()
  assert.deepEqual(calls, ['start', 'tick', 'forget', 'tick', 'stop'])
  assert.deepEqual(events, ['event.watchStarted', 'event.watchResumed', 'event.watchStopped'])

  refuse = { code: 'betsyPrint.windowsOnly' }
  assert.deepEqual(await watcher.start(), { ok: false, error: refuse })
  assert.equal(state.running, false)
  assert.equal(events.at(-1), 'betsyPrint.windowsOnly')
})
