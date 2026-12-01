/**
 * Печать фиши из Betsy (контроль качества, «Запись»): цвета доски, жёсткие проверки выделенного, постобработка
 * фиши (один элемент, серии диапазоном, без DoP), порядок печати — с подделкой Betsy вместо окон Windows,
 * клиент драйвера окон — с подделкой вместо PowerShell. Настоящий Betsy в проверках не нужен.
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
import { classifyCell } from '../src/engine/betsy/print/BoardColors'
import { fixFisa, seriesLabel } from '../src/engine/betsy/print/FisaDocx'
import { checkSelection, parseNumber, type ReportRow, type SelectionFacts } from '../src/engine/betsy/print/SelectionChecks'
import { WinDriver, WinDriverError } from '../src/engine/betsy/print/windows/WinDriver'
import { CancelledError, cancelSignal } from '../src/engine/Cancel'
import { MemorySink, RunReport } from '../src/engine/RunReport'
import { MessageError } from '../src/shared/messages'
import { ENGINE_CANCEL, ENGINE_EXIT, isCancellable, runOutcome } from '../src/shared/protocol'
import { betsyManual, betsySource, canWriteBetsy, DEFAULT_SETTINGS, hasTables, parseSettings } from '../src/shared/settings'

// ── Фиша, как её печатает Betsy ─────────────────────────────────────────────

/** Абзац в рамке. */
const frame = (x: number, y: number, w: number, text = '', pageBreak = false) =>
  `<w:p><w:pPr><w:framePr w:w="${w}" w:h="300" w:hRule="exact" w:wrap="auto" w:vAnchor="page" w:hAnchor="margin" w:x="${x}" w:y="${y}"/></w:pPr>` +
  `${text ? `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>` : ''}${pageBreak ? '<w:r><w:br w:type="page"/></w:r>' : ''}</w:p>`

/** Страница элемента: COD ELEMENT, Serie, DoP, TURNAT LA; в конце — разрыв страницы. */
const page = (code: string, serie: number, dop: number, last: boolean) =>
  [
    frame(293, 2523, 1549, 'COD ELEMENT:'),
    frame(1898, 2523, 5603, code),
    frame(293, 2835, 662, 'Serie:'),
    frame(1011, 2835, 968, String(serie)),
    frame(2006, 2835, 540, 'DoP:'),
    frame(2574, 2835, 1384, String(dop)),
    frame(7556, 2816, 1277, 'TURNAT LA:'),
    frame(8889, 2816, 1693, '03/11/2026', !last),
  ].join('')

/** Фиша на несколько элементов (серии подряд с `first`). */
async function fisaDocx(series: number[], code: (i: number) => string = () => 'PO08-TIP1'): Promise<Buffer> {
  const body = series.map((s, i) => page(code(i), s, 636667 + i, i === series.length - 1)).join('') + '<w:sectPr><w:pgSz w:w="11908" w:h="16833"/></w:sectPr>'
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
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
  assert.deepEqual(seriesLabel([1, 2, 3, 109, 5, 6, 7]), { text: '1:3, 5:7 [109]', warnings: ['gaps', 'order'] })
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
  assert.deepEqual(texts(xml), ['COD ELEMENT:', 'PO08-TIP1', 'Serie:', '628:630', 'TURNAT LA:', '03/11/2026'])
  assert.match(xml, /w:w="1150"[^>]*w:x="1011"/, 'рамка серии — под «628:630»')
  assert.doesNotMatch(xml, /w:type="page"/, 'разрывов страниц нет')
  assert.match(xml, /<w:sectPr>/, 'свойства раздела остались')
  const again = await fixFisa(fixed.bytes!, { pcs: 3, item: 'PO08-TIP1', series: [628, 629, 630] })
  assert.equal(again.bytes, null)
  assert.equal(again.serie, '628:630')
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
function fakeDesk(over: Partial<SelectionFacts> = {}, onReport: () => void = () => undefined) {
  const f = facts(over)
  const calls: string[] = []
  const operator: { escape: () => void } = { escape: () => assert.fail('мышь не заблокирована') }
  const desk: BetsyDesk = {
    hold: async (onEscape) => void (calls.push('hold'), (operator.escape = onEscape)),
    release: async () => void calls.push('release'),
    attach: async () => (calls.push('attach'), { title: 'BETSY.NET — Somaco', pid: 42 }),
    preflight: async () => void calls.push('preflight'),
    focus: async () => (calls.push('focus'), true),
    selection: async () => ({ pcs: f.pcs, text: `Pcs: ${f.pcs}` }),
    board: async (active) => (calls.push(`board:${active}`), f.board),
    report: async (kind) => (calls.push(kind), onReport(), kind === 'reinforcement' ? [...f.reinforcement] : [...f.production]),
    setTemplate: async (template) => void calls.push(`template:${template}`),
    printDocx: async (_template, file) => {
      calls.push(`print:${path.basename(file)}`)
      fs.writeFileSync(file, await fisaDocx(checkSelection(f).series))
      return true
    },
    closePopups: async () => void calls.push('closePopups'),
    centerCursor: async () => void calls.push('center'),
    close: () => void calls.push('close'),
  }
  return { desk, calls, operator }
}

/** Печать с подделкой Betsy в новую директорию; отмена во время чтения отчёта — из программы или Esc оператора. */
async function print(apply: boolean, over: Partial<SelectionFacts> = {}, cancelOnReport: 'program' | 'escape' | null = null) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-print-')), 'Rapoarte')
  const cancel = new AbortController()
  const fake = fakeDesk(over, () => (cancelOnReport === 'program' ? cancel.abort() : cancelOnReport === 'escape' ? fake.operator.escape() : undefined))
  const { desk, calls } = fake
  const sink = new MemorySink()
  const report = new RunReport(sink, 'betsy-print', apply)
  let code: number
  let error: unknown = null
  try {
    code = await new BetsyPrinter({ dir, apply, backupDays: 30 }, report, '2026-12-01T10-00-00-000Z', cancel.signal, async () => desk).run()
  } catch (e) {
    error = e
    if (!(e instanceof CancelledError)) report.fail((e as { msg: never }).msg)
    code = 1
  }
  return { dir, calls, code, summary: report.summary, error, text: [...sink.lines, ...sink.warnings].join('\n') }
}

test('печать: проверки → шаблон Armat → фиша в директории рапортов, обработана, копия до обработки', async () => {
  const { dir, calls, code, summary } = await print(true)
  assert.equal(code, 0)
  assert.equal(runOutcome(summary, code), 'wrote')
  const name = summary.print!.file!
  assert.match(name, /^Betsy report \d{2}\.\d{2}\.\d{4}-\d{2}\.\d{2}\.\d{2} [0-9a-f]{6}\.docx$/)
  const id = /([0-9a-f]{6})\.docx$/.exec(name)![1]
  // мышь оператора — заблокирована, курсор — в середине до начала и после конца; Betsy сохраняет под простым именем
  assert.deepEqual(calls, ['hold', 'center', 'attach', 'preflight', 'focus', 'board:true', 'reinforcement', 'production', 'template:Fisa Produs elem din Beton Armat TM', `print:Betsy report ${id}.docx`, 'closePopups', 'center', 'release', 'close'])
  assert.deepEqual(fs.readdirSync(dir).sort(), ['backup', name].sort(), 'напечатанное переименовано в имя с датой')
  assert.deepEqual({ ...summary.print!, failed: summary.print!.failed.length }, { element: 'PO08-TIP1', serie: '628:630', kind: 'armat', pcs: 3, template: 'Fisa Produs elem din Beton Armat TM', file: name, failed: 0, passed: 22 })
  assert.deepEqual(texts(await documentXml(fs.readFileSync(path.join(dir, name)))).slice(2, 4), ['Serie:', '628:630'])
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backup', 'Betsy')), [`2026-12-01T10-00-00-000Z_${name}`], 'копия — в папке Betsy')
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
  assert.deepEqual(cancelled.calls, ['hold', 'center', 'attach', 'preflight', 'focus', 'board:true', 'reinforcement', 'closePopups', 'center', 'release', 'close'])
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
  const printer = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30 }, new RunReport(new MemorySink(), 'betsy-print', true), 'stamp', cancel.signal, () => new Promise((resolve) => (late = resolve)))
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
  const run = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30 }, report, 'stamp', undefined, async () => desk).run()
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
  assert.equal(isCancellable('betsy'), true)
  assert.equal(isCancellable('write'), false)
  assert.equal(isCancellable(null), false)
})

test('«Запись» нажата ещё раз: отмена один раз, пока прогон завершается; без прогона — нечего отменять', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  let cancels = 0
  const runner = { cancel: () => (cancels++, true) }
  const sync = new SyncService({ getSnapshot: () => DEFAULT_SETTINGS } as never, { event: () => undefined } as never, runner as never)
  assert.deepEqual(sync.cancelWrite(), { ok: false })
  sync.patch({ busy: 'write' })
  assert.deepEqual(sync.cancelWrite(), { ok: false }, 'синхронизацию цеха «Запись» не отменяет')
  sync.patch({ busy: 'betsyPrint' })
  assert.deepEqual(sync.cancelWrite(), { ok: true })
  assert.deepEqual(sync.cancelWrite(), { ok: true })
  assert.equal(cancels, 1)
  assert.equal(sync.getSnapshot().cancelling, true)
})

test('параметры, настройки, итог: --calitate --print; «Запись» у качества, без «Вручную» и без таблиц', () => {
  const o = parseEngineOptions(['--calitate', '--print', '--apply', '/r/Rapoarte'], {})
  assert.equal(o.command, 'betsy-print')
  assert.equal(o.apply, true)
  assert.equal(o.betsy, '/r/Rapoarte')
  assert.deepEqual(o.desk, { kind: 'calitate', file: '' })
  const s = parseSettings({ betsy: { manual: true, dirs: { local: '/out' }, files: { local: '/r.docx' } } })
  assert.equal(canWriteBetsy('calitate'), true)
  assert.equal(canWriteBetsy('atelier'), false)
  assert.equal(betsyManual(s, 'calitate'), false)
  assert.equal(betsySource(s, 'calitate'), '/out', 'у качества — директория, куда ложится фиша')
  assert.equal(betsySource(s, 'laborator'), '/r.docx')
  assert.equal(hasTables('calitate'), false)
  assert.equal(hasTables('laborator'), true)
  assert.deepEqual(parseSettings({}).betsy, DEFAULT_SETTINGS.betsy)
})

test('«Старт» у качества — просмотр Betsy: начало, первая проверка, конец; не начался — слежения нет', async () => {
  const { ConsumWatcher } = await import('../src/host/ConsumWatcher')
  const state = { ...DEFAULT_SETTINGS, workplace: 'calitate' as const }
  const settings = { getSnapshot: () => state, update: (patch: object) => Object.assign(state, patch), consumFiles: () => [], files: () => state.files.local }
  const events: string[] = []
  const journal = { event: (_level: string, msg: { code: string }) => events.push(msg.code) }
  const run = { status: 'idle', busy: null }
  const sync = { patch: (patch: object) => Object.assign(run, patch), getSnapshot: () => run, readyToRead: () => assert.fail('таблиц у качества нет') }
  const calls: string[] = []
  let refuse: { code: string } | null = null
  const betsy = { start: async () => (calls.push('start'), refuse as never), tick: async () => void calls.push('tick'), stop: () => void calls.push('stop') }
  const watcher = new ConsumWatcher(settings as never, journal as never, sync as never)
  watcher.betsy = betsy

  assert.deepEqual(await watcher.start(), { ok: true })
  assert.equal(run.status, 'watching')
  watcher.stop()
  assert.deepEqual(calls, ['start', 'tick', 'stop'])
  assert.deepEqual(events, ['event.watchBetsy', 'event.watchStopped'])

  refuse = { code: 'betsyPrint.windowsOnly' }
  assert.deepEqual(await watcher.start(), { ok: false, error: refuse })
  assert.equal(state.running, false)
  assert.equal(events.at(-1), 'betsyPrint.windowsOnly')
})
