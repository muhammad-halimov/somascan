/**
 * Результат лаборатории в фише Betsy (`engine/betsy/LabResult`, часть печати фиши у контроля качества): элемент фиши
 * находится в таблице лаборатории (тот же элемент, заполненные прочность / Nr.bul. / Data, «Data» — за 0–3 рабочих
 * дня до «TURNAT LA», выходные не в счёт; «Data turn. elem.» не в счёт; лучшая — с серией фиши), прочность, дата
 * и подпись лаборанта ложатся в строку результата: у армированного элемента — «Rc decofr.» в строку 6,
 * у преднапряжённого — «Rc transf.» в строку 7. Копия таблицы, таблица не меняется; повторная запись заменяет
 * записанное. Фиша и таблица — как настоящие: рамки Betsy (`w:framePr`; ячейка — и одним прогоном с переносами, как
 * в DOCX из Betsy) и разделённая таблица лаборатории.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import JSZip from 'jszip'
import { BetsyReport, isReportName, parseReportDate } from '../src/engine/betsy/BetsyReport'
import { pngSize } from '../src/engine/betsy/FrameDocument'
import { LabResult } from '../src/engine/betsy/LabResult'
import { dateLabel, isWeekend, workdaysBefore, workdaysBetween } from '../src/engine/dates'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import { sameElement, sameProject, seriesContains, valueLabel } from '../src/engine/laborator/LabMatch'
import { MemorySink, RunReport } from '../src/engine/RunReport'
import { StorageService } from '../src/host/StorageService'
import { MessageError, type Message } from '../src/shared/messages'
import { betsyDir, DEFAULT_SETTINGS, parseSettings, type AppSettings } from '../src/shared/settings'
import { day, png, writeLaborator } from './fixtures'

// ── Рапорт ───────────────────────────────────────────────────────────────────

/**
 * Абзац в рамке (как у Betsy): место и размер в twips, текст — строки через `<w:br/>`: по прогону на строку
 * (документ, сохранённый в Word) или одним прогоном (`oneRun`, DOCX прямо из Betsy).
 */
function frame(x: number, y: number, w: number, h: number, text = '', oneRun = false): string {
  const rPr = '<w:rPr><w:rStyle w:val="CharacterStyle13"/></w:rPr>'
  const lines = text ? text.split('\n') : []
  const runs = oneRun
    ? `<w:r>${rPr}${lines.map((line, i) => `${i ? '<w:br w:type="textWrapping" />' : ''}<w:t xml:space="preserve">${line}</w:t>`).join('')}</w:r>`
    : lines.map((line, i) => `<w:r>${rPr}${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${line}</w:t></w:r>`).join('')
  return `<w:p><w:pPr><w:pStyle w:val="ParagraphStyle1"/><w:framePr w:w="${w}" w:h="${h}" w:hRule="exact" w:wrap="auto" w:vAnchor="page" w:hAnchor="margin" w:x="${x}" w:y="${y}"/><w:rPr><w:rStyle w:val="CharacterStyle14"/></w:rPr></w:pPr>${runs}</w:p>`
}

/** Ячейка таблицы рапорта: рамка с линиями и рамка с текстом поверх (на 28 twips правее). */
const cell = (x: number, y: number, w: number, h: number, text = '', oneRun = false) => frame(x, y, w, h) + frame(x + 28, y, w - 26, h - 15, text, oneRun)

/** Описание строки результата: армированный — 6 (точки подряд), преднапряжённый — 7 (точки через перенос строки). */
const LAB_ROW = {
  armat: { y: 10097, n: '6.', text: '  a)Rezistenta betonului la decofrare ………........N/mm2\n  b)Rezistenta betonului la 28 de zile conform R.I. 28 de zile.' },
  prec: { y: 10400, n: '7.', text: '  a)Rezistenta betonului la transfer ........\n..............................N/mm2    b)\nRezistenta betonului la 28 de zile conform R.I. 28\nde zile.' },
} as const

/** Рапорт Betsy: заголовок фиши, шапка элемента, заголовки таблицы и строка результата лаборатории. */
async function betsyDocx(fields: { code?: string; serie?: string; project?: string; cast?: string; labRow?: boolean; kind?: 'armat' | 'prec'; oneRun?: boolean } = {}): Promise<Buffer> {
  const { code = 'PO08-TIP1', serie = '628', project = '92/8752', cast = '03/11/2026', labRow = true, kind = 'armat', oneRun = false } = fields
  const row = LAB_ROW[kind]
  const body = [
    frame(4500, 900, 4400, 600, `FISA PRODUS\nELEMENTE DIN BETON ${kind === 'prec' ? 'PRECOMPRIMAT' : 'ARMAT'}`),
    frame(293, 1851, 1351, 327, 'PROIECT NR:'),
    frame(1898, 1851, 5801, 327, project),
    frame(293, 2181, 1430, 342, 'TIP ELEMENT:'),
    frame(1898, 2181, 5726, 342, `PREDALA POD ${code}`),
    frame(293, 2523, 1549, 312, 'COD ELEMENT:'),
    frame(1898, 2523, 5603, 312, code),
    frame(293, 2835, 662, 312, 'Serie:'),
    frame(1011, 2835, 968, 312, serie),
    frame(2006, 2835, 540, 309, 'DoP:'),
    frame(2574, 2835, 1384, 312, '636667'),
    frame(7556, 2816, 1277, 327, 'TURNAT LA:'),
    frame(8889, 2816, 1693, 327, cast),
    cell(349, 3143, 3406, 750, 'Operatia'),
    cell(3799, 3143, 957, 750, kind === 'prec' ? 'DATA' : 'Data'),
    cell(10134, 3143, 1182, 750, 'Semnatura'),
    cell(3799, 3893, 957, 1251, '23/11/2026'),
    ...(labRow
      ? [
          cell(43, row.y, 263, 923, row.n),
          cell(349, row.y, 3406, 923, row.text, oneRun),
          cell(3799, row.y, 957, 923, kind === 'prec' ? '' : '24/11/2026'),
          cell(4802, row.y, 2550, 923, 'Sef Laborator:'),
          cell(10134, row.y, 1182, 923),
        ]
      : []),
  ].join('')
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
}

// ── Таблица лаборатории ──────────────────────────────────────────────────────

/** Папка с таблицей лаборатории, папкой рапортов (в ней фиша) и подписью лаборанта. */
async function workspace(report: Parameters<typeof betsyDocx>[0] = {}, ext: 'xlsx' | 'xls' = 'xlsx') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-betsy-'))
  const lab = path.join(dir, `Laborator.${ext}`)
  await writeLaborator(lab)
  const reports = path.join(dir, 'Rapoarte')
  fs.mkdirSync(reports)
  const latest = path.join(reports, 'Betsy_report.docx')
  fs.writeFileSync(latest, await betsyDocx(report))
  const signature = path.join(dir, 'laborator.png')
  fs.writeFileSync(signature, png(40, 10))
  return { dir, lab, reports, latest, signature }
}

/** Метка копий в тестах. */
const STAMP = '2026-11-03_10-00-00'

/**
 * Результат лаборатории — в фишу `f.latest` (как его записывает печать): заполненная фиша сохраняется и сверяется.
 * @returns Что записано (`lab`), предупреждения и технический вывод; не записано — `error` (фиша не тронута).
 */
async function write(f: { lab: string; latest: string }, signature = '') {
  const sink = new MemorySink()
  const report = new RunReport(sink, 'betsy-print', true)
  const text = () => sink.lines.join('\n')
  try {
    const filled = await new LabResult({ lab: f.lab, signature, backupDays: 30 }, report, STAMP).fill(new Uint8Array(fs.readFileSync(f.latest)), path.basename(f.latest))
    fs.writeFileSync(f.latest, filled.bytes)
    assert.deepEqual(await LabResult.verify(new Uint8Array(fs.readFileSync(f.latest)), filled), [], 'записанное на месте')
    return { lab: filled.summary, error: null, warnings: report.summary.warnings, text: text() }
  } catch (e) {
    if (!(e instanceof MessageError)) throw e
    return { lab: null, error: e.msg as Message, warnings: report.summary.warnings, text: text() }
  }
}

const open = async (file: string) => BetsyReport.open(fs.readFileSync(file))

// ── Тесты ────────────────────────────────────────────────────────────────────

test('элемент: «COD ELEMENT» = конец названия + символ; серии и диапазоны; номер проекта в начале серии', () => {
  assert.equal(sameElement('PO08-TIP1', 'PREDALE POD \nPO 08', 'TIP 1'), true)
  assert.equal(sameElement('PO08-TIP1', 'PREDALE POD PO 08', 'TIP 1f'), false)
  assert.equal(sameElement('PO08-TIP1', 'PREDALE POD PO 01', 'TIP 1'), false)
  assert.equal(sameElement('C2', 'CADRU PREFABRICAT', 'C2'), true)
  assert.equal(sameElement('C2', 'CADRU PREFABRICAT', "C2'"), false)
  assert.equal(sameElement('', 'CADRU', 'C2'), false)
  assert.equal(seriesContains('92/8752-P-1-628÷650', '628'), true)
  assert.equal(seriesContains('92/8752-P-1-628÷650', '651'), false)
  assert.equal(seriesContains('92/8752-P-1f- 26;27;28', '27'), true)
  assert.equal(seriesContains('133/2022-ZP 1-405;406;407', '406'), true)
  assert.equal(seriesContains('STD-C2-71;72', ''), false)
  // серии фиши контроля качества — диапазоном: подходит, если хоть одна есть в строке
  assert.equal(seriesContains('92/8752-P-1f-968÷975', '968:982'), true)
  assert.equal(seriesContains('92/8752-P-1f-976;983', '968 : 982'), true)
  assert.equal(seriesContains('92/8752-P-1f-960÷967', '968:982'), false)
  assert.equal(seriesContains('92/8752-P-1-5;6', '1:3, 5:7 [109]'), true)
  assert.equal(seriesContains('92/8752-P-1-109', '1:3, 5:7 [109]'), true)
  assert.equal(seriesContains('92/8752-P-1-4', '1:3, 5:7 [109]'), false)
  assert.equal(sameProject('92/8752-P-1-628÷650', '92/8752'), true)
  assert.equal(sameProject('92/87521-P-1', '92/8752'), false)
  assert.equal(sameProject('STD-C2-71', '92/8752'), false)
  assert.equal(valueLabel(34), '34.0')
  assert.equal(valueLabel(33.3), '33.3')
  assert.equal(valueLabel(33.25), '33.25')
})

test('рабочие дни: выходные не в счёт', () => {
  assert.equal(isWeekend(day(31, 10)), true)
  assert.equal(isWeekend(day(2)), false)
  assert.equal(workdaysBetween(day(30, 10), day(2)), 1, 'пятница → понедельник')
  assert.equal(workdaysBetween(day(31, 10), day(2)), 1, 'суббота → понедельник')
  assert.equal(workdaysBetween(day(3), day(3)), 0)
  assert.equal(workdaysBetween(day(28, 10), day(3)), 4)
  assert.equal(workdaysBetween(day(2), day(16)), 10, 'две недели')
  assert.equal(workdaysBetween(day(3), day(28, 10)), -4)
  assert.deepEqual(workdaysBefore(day(3), 3), day(29, 10), 'вт 03.11 → чт 29.10')
  assert.deepEqual(workdaysBefore(day(2), 3), day(28, 10), 'пн 02.11 → ср 28.10')
  assert.deepEqual(workdaysBefore(day(4), 3), day(30, 10), 'ср 04.11 → пт 30.10')
  assert.deepEqual(workdaysBefore(day(9), 0), day(9), '0 дней — только сам день')
})

test('даты рапорта, размер PNG, имена рапортов (замки Word и скрытые — мимо)', () => {
  assert.deepEqual(parseReportDate('03/11/2026'), day(3))
  assert.equal(parseReportDate('31/02/2026'), null)
  assert.equal(parseReportDate('—'), null)
  assert.equal(dateLabel(day(3), '/'), '03/11/2026')
  assert.deepEqual(pngSize(png(40, 10)), { width: 40, height: 10 })
  assert.equal(pngSize(Buffer.from('not a png at all, really not')), null)
  assert.deepEqual(['a.docx', '~$b.docx', '.c.docx', 'd.pdf', 'e.DOCX'].filter(isReportName), ['a.docx', 'e.DOCX'])
})

test('рапорт: элемент из рамок, строка 6; запись и повторная запись заменяют записанное', async () => {
  const doc = await BetsyReport.open(await betsyDocx())
  assert.equal(doc.kind, 'armat')
  assert.deepEqual(doc.element, { code: 'PO08-TIP1', serie: '628', project: '92/8752', castText: '03/11/2026', cast: day(3) })
  assert.deepEqual(doc.lab, { row: 6, value: null, date: '24/11/2026', signed: false })
  await doc.fill({ value: '33.3', date: '03/11/2026', signature: { png: png(40, 10), width: 40, height: 10 } })
  const once = await BetsyReport.open(await doc.toBytes())
  assert.deepEqual(once.lab, { row: 6, value: '33.3', date: '03/11/2026', signed: true })
  await once.fill({ value: '35.0', date: '02/11/2026', signature: { png: png(40, 10), width: 40, height: 10 } })
  const bytes = await once.toBytes()
  const twice = await BetsyReport.open(bytes)
  assert.deepEqual(twice.lab, { row: 6, value: '35.0', date: '02/11/2026', signed: true })
  const zip = await JSZip.loadAsync(bytes)
  const xml = await zip.file('word/document.xml')!.async('string')
  assert.equal(xml.match(/<w:drawing>/g)?.length, 1, 'одна подпись')
  assert.equal(xml.match(/<w:b\/>/g), null, 'прочность — без жирного, как текст строки')
  assert.match(xml, /decofrare <\/w:t><\/w:r><w:r><w:rPr><w:rStyle w:val="CharacterStyle13"\/><\/w:rPr><w:t xml:space="preserve">35\.0<\/w:t><\/w:r><w:r><w:rPr><w:rStyle w:val="CharacterStyle13"\/><\/w:rPr><w:t xml:space="preserve"> N\/mm2/)
  assert.ok(zip.file('word/media/somasync-signature.png'))
  assert.match(await zip.file('[Content_Types].xml')!.async('string'), /Extension="png"/)
  assert.equal((await zip.file('word/_rels/document.xml.rels')!.async('string')).match(/media\/somasync-signature\.png/g)?.length, 1)
})

test('DOCX прямо из Betsy: ячейка одним прогоном с переносами — прочность встаёт перед «N/mm2», строка «b)» на месте', async () => {
  const doc = await BetsyReport.open(await betsyDocx({ oneRun: true }))
  await doc.fill({ value: '37.5', date: '28/11/2026', signature: null })
  const once = await BetsyReport.open(await doc.toBytes())
  assert.deepEqual(once.lab, { row: 6, value: '37.5', date: '28/11/2026', signed: false })
  await once.fill({ value: '40.1', date: '29/11/2026', signature: null })
  const bytes = await once.toBytes()
  assert.deepEqual((await BetsyReport.open(bytes)).lab, { row: 6, value: '40.1', date: '29/11/2026', signed: false })
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string')
  const text = xml.replace(/<w:br[^>]*\/>/g, '\n').replace(/<[^>]+>/g, '')
  assert.match(text, /a\)Rezistenta betonului la decofrare 40\.1 N\/mm2\n  b\)Rezistenta betonului la 28 de zile/)
})

test('фиша преднапряжённого элемента: строка 7 «…la transfer», точки через перенос строки', async () => {
  const doc = await BetsyReport.open(await betsyDocx({ kind: 'prec', oneRun: true, code: '210-C2a', cast: '23/11/2026' }))
  assert.equal(doc.kind, 'prec')
  assert.deepEqual(doc.lab, { row: 7, value: null, date: '', signed: false })
  await doc.fill({ value: '52.4', date: '20/11/2026', signature: { png: png(40, 10), width: 40, height: 10 } })
  const bytes = await doc.toBytes()
  assert.deepEqual((await BetsyReport.open(bytes)).lab, { row: 7, value: '52.4', date: '20/11/2026', signed: true })
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string')
  const text = xml.replace(/<w:br[^>]*\/>/g, '\n').replace(/<[^>]+>/g, '')
  assert.match(text, /la transfer 52\.4 N\/mm2 {4}b\)\nRezistenta/, 'точки и перенос между ними заменены прочностью')
})

test('рапорт другого вида — ошибка с причиной', async () => {
  await assert.rejects(BetsyReport.open(await betsyDocx({ labRow: false })), (e: Error & { msg?: { code: string } }) => e.msg?.code === 'betsy.noLabRow')
  await assert.rejects(BetsyReport.open(await betsyDocx({ labRow: false, kind: 'prec' })), (e: Error & { msg?: { code: string; params?: { text?: string } } }) => e.msg?.params?.text === 'Rezistenta betonului la transfer')
  await assert.rejects(BetsyReport.open(Buffer.from('not a zip')), (e: Error & { msg?: { code: string } }) => e.msg?.code === 'betsy.notDocx')
})

test('результат в фишу: строка с серией фиши, копия таблицы, таблица не меняется', async () => {
  const f = await workspace()
  const labBefore = fs.readFileSync(f.lab)
  const { lab, error } = await write(f, f.signature)
  assert.equal(error, null)
  assert.deepEqual(lab, {
    element: 'PO08-TIP1', cast: '03/11/2026', reportRow: 6, column: 'Rc decofr.',
    row: 11, value: '35.0', bulletin: '1200B', date: '31.10.2026', signature: 'laborator.png', others: 1,
  })
  assert.deepEqual((await open(f.latest)).lab, { row: 6, value: '35.0', date: '31/10/2026', signed: true })
  assert.deepEqual(fs.readFileSync(f.lab), labBefore, 'таблица лаборатории не меняется')
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'backup', 'Laborator')), [`${STAMP}_Laborator.xlsx`])
})

test('результат в фишу: без серии — самая поздняя «Data»; без подписи — предупреждение, результат без подписи', async () => {
  const f = await workspace({ serie: '' })
  const { lab, warnings } = await write(f)
  assert.equal(lab?.row, 8)
  assert.equal(lab?.value, '33.3')
  assert.equal(lab?.signature, null)
  assert.ok(warnings.some((w) => w.code === 'betsy.noSignature'))
  assert.deepEqual((await open(f.latest)).lab, { row: 6, value: '33.3', date: '03/11/2026', signed: false })
})

test('результат в фишу: преднапряжённый элемент — «Rc transf.» в строку 7, «Rc decofr.» той же строки не берётся', async () => {
  const f = await workspace({ kind: 'prec', oneRun: true, code: '210-C2a', serie: '3', cast: '23/11/2026' })
  const { lab, error, text } = await write(f, f.signature)
  assert.equal(error, null, text)
  assert.deepEqual(lab, {
    element: '210-C2a', cast: '23/11/2026', reportRow: 7, column: 'Rc transf.',
    row: 12, value: '52.4', bulletin: '1201B', date: '20.11.2026', signature: 'laborator.png', others: 0,
  })
  assert.match(text, /Фиша Prec: результат лаборатории — «Rc transf\.» в строку 7/)
  assert.match(text, /Rc transf\. — колонка J \(прочность, Nr\.bul\. и Data в одной ячейке\)/)
  assert.deepEqual((await open(f.latest)).lab, { row: 7, value: '52.4', date: '20/11/2026', signed: true })
})

test('таблица лаборатории .xls (Excel 97–2003): армированный и преднапряжённый элементы — как из .xlsx, копия — .xls', async () => {
  const armat = await workspace({}, 'xls')
  const ok = await write(armat, armat.signature)
  assert.equal(ok.error, null, ok.text)
  assert.deepEqual([ok.lab?.row, ok.lab?.value, ok.lab?.bulletin, ok.lab?.date], [11, '35.0', '1200B', '31.10.2026'])
  assert.deepEqual(fs.readdirSync(path.join(armat.dir, 'backup', 'Laborator')), [`${STAMP}_Laborator.xls`])
  const prec = await workspace({ kind: 'prec', code: '210-C2a', serie: '3', cast: '23/11/2026' }, 'xls')
  const transf = await write(prec, prec.signature)
  assert.equal(transf.error, null, transf.text)
  assert.deepEqual([transf.lab?.column, transf.lab?.row, transf.lab?.value, transf.lab?.date], ['Rc transf.', 12, '52.4', '20.11.2026'])
})

test('результат не записывается: нет строки в таблице, таблицы нет — причина, фиша как была', async () => {
  const f = await workspace({ cast: '20/11/2026' })
  const before = fs.readFileSync(f.latest)
  const none = await write(f, f.signature)
  assert.deepEqual(none.error, { code: 'betsy.noLabEntry', params: { code: 'PO08-TIP1', column: 'Rc decofr.', from: '17.11.2026', to: '20.11.2026' } })
  assert.deepEqual(fs.readFileSync(f.latest), before)
  const gone = path.join(f.dir, 'нет.xlsx')
  assert.deepEqual((await write({ lab: gone, latest: f.latest }, f.signature)).error, { code: 'betsy.notFound', params: { path: gone } })
})

test('сверка сохранённой фиши: другое значение, дата или пропавшая подпись — расхождение', async () => {
  const f = await workspace()
  await write(f, f.signature)
  const saved = new Uint8Array(fs.readFileSync(f.latest))
  const fill = { value: '35.0', date: '31/10/2026', signature: { png: png(40, 10), width: 40, height: 10 } }
  assert.deepEqual(await LabResult.verify(saved, { row: 6, fill }), [])
  assert.deepEqual((await LabResult.verify(saved, { row: 6, fill: { ...fill, value: '36.0', date: '01/11/2026' } })).map((m) => m.code), ['betsy.verifyValue', 'betsy.verifyDate'])
  const unsigned = await workspace()
  await write(unsigned)
  assert.deepEqual((await LabResult.verify(new Uint8Array(fs.readFileSync(unsigned.latest)), { row: 6, fill })).map((m) => m.code), ['betsy.verifySignature'])
})

test('настройки: директория рапортов — своя у каждого места хранения, у рабочего места — по его месту хранения', () => {
  assert.deepEqual(parseSettings({}).betsy, DEFAULT_SETTINGS.betsy)
  const s: AppSettings = parseSettings({
    target: 'googleDrive',
    desks: { calitate: { target: 'smb' } },
    // прежние поля (рапорт вручную) не читаются
    betsy: { manual: true, dirs: { local: '/l', smb: '/Volumes/Atelier/Betsy', googleDrive: '/g' }, files: { smb: '/Volumes/Atelier/Betsy/r.docx' } },
  })
  assert.deepEqual(s.betsy, { dirs: { local: '/l', smb: '/Volumes/Atelier/Betsy', googleDrive: '/g' } })
  assert.equal(betsyDir(s, 'calitate'), '/Volumes/Atelier/Betsy')
  assert.equal(betsyDir(s, 'atelier'), '/g')
})

test('«Хранилище»: директория рапортов — есть и пишется, сколько в ней рапортов; файл вместо директории', async () => {
  const f = await workspace()
  const settings = { getSnapshot: () => DEFAULT_SETTINGS }
  const storage = new StorageService(settings as never, null as never, null as never)
  assert.deepEqual(await storage.checkBetsyDir(f.reports), { ok: true, msg: { code: 'check.betsyDirOk', params: { n: 1 } } })
  assert.deepEqual((await storage.checkBetsyDir(f.latest)).msg, { code: 'check.betsyNotDir' })
  assert.deepEqual((await storage.checkBetsyDir(path.join(f.dir, 'nope'))).msg, { code: 'betsy.notFound', params: { path: path.join(f.dir, 'nope') } })
  assert.deepEqual((await storage.checkBetsyDir('')).msg, { code: 'check.noPath' })
})

test('подписи для движка: печать — технолога, цеха и лаборанта; чтение таблицы лаборатории — лаборанта', () => {
  const env = { SIGNATURE: '/sig/calitate.png', SIGNATURE_ATELIER: '/sig/atelier.png', SIGNATURE_LAB: '/sig/laborator.png' }
  const o = parseEngineOptions(['--print', '--apply', '/r', '/t/Laborator.xlsx'], env)
  assert.equal(o.command, 'betsy-print')
  assert.deepEqual([o.betsyDir, o.lab], ['/r', '/t/Laborator.xlsx'])
  assert.deepEqual([o.signature, o.atelierSignature, o.labSignature], ['/sig/calitate.png', '/sig/atelier.png', '/sig/laborator.png'])
  assert.equal(parseEngineOptions(['--print', '--apply', '/r'], {}).lab, '', 'таблица лаборатории необязательна')
})

test('«Запись» у цеха пока не настроена, у качества вне Windows — ошибка: движок не запускается', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  const cases = [
    ['atelier', 'warn', 'betsy.notConfigured'],
    ...(process.platform === 'win32' ? [] : [['calitate', 'err', 'betsyPrint.windowsOnly']]),
  ] as const
  for (const [workplace, level, code] of cases) {
    const events: Array<{ level: string; code: string }> = []
    const journal = { event: (l: string, msg: { code: string }) => events.push({ level: l, code: msg.code }) }
    const runner = { runJson: () => assert.fail('движок не должен запускаться') }
    const sync = new SyncService({ getSnapshot: () => ({ ...DEFAULT_SETTINGS, workplace }) } as never, journal as never, runner as never)
    assert.deepEqual(await sync.writeBetsy(), { ok: false, error: { code } })
    assert.deepEqual(events, [{ level, code }])
  }
})

test('результат в фишу: окно по рабочим дням — «Data» в среду подходит к «TURNAT LA» в понедельник (5 календарных дней)', async () => {
  const f = await workspace({ serie: '', cast: '02/11/2026' })
  const { lab, text } = await write(f)
  // подходят строка 11 (сб 31.10) и строка 6 (ср 28.10); строка 8 (вт 03.11) — позже «TURNAT LA»
  assert.equal(lab?.row, 11)
  assert.equal(lab?.others, 1)
  assert.match(text, /\(1\): 6 /)
})
