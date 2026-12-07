/**
 * Движок целиком на синтетических книгах: план, запись, проверка после записи, повторный прогон,
 * отложенная запись при открытом файле.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import ExcelJS from 'exceljs'
import { ConsumBook } from '../src/engine/books/ConsumBook'
import { patchIds } from '../src/engine/books/ConsumIdPatcher'
import { ProbeBook, YELLOW } from '../src/engine/books/ProbeBook'
import { reconcileRows, SarjeleBook } from '../src/engine/books/SarjeleBook'
import { decodeRange, hasFill, parseBlockDate } from '../src/engine/Cells'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import { Backups, FileLock } from '../src/engine/FileGuard'
import { MemorySink, type TextSink } from '../src/engine/RunReport'
import { formatIn, MessageError, type Message } from '../src/shared/messages'
import { SyncEngine } from '../src/engine/SyncEngine'
import { ENGINE_EXIT, type RunSummary, type TechLevel } from '../src/shared/protocol'
import { makeWorkspace, PROJECT, writeConsum, type Workspace } from './fixtures'

/** Запускает движок с аргументами. */
async function run(ws: Workspace, args: string[], env: NodeJS.ProcessEnv = {}) {
  const reporter = new MemorySink()
  const jsonOut = path.join(ws.dir, `out-${Date.now()}-${Math.random()}.json`)
  const options = parseEngineOptions([...args, ws.consum, ws.sarjele, ws.probe], { ...ws.env, ...env, JSON_OUT: jsonOut }, new Date(2026, 9, 19))
  const code = await new SyncEngine(options, reporter, new Date(2026, 9, 19)).run()
  const json = fs.existsSync(jsonOut) ? (JSON.parse(fs.readFileSync(jsonOut, 'utf8')) as RunSummary) : null
  return { code, reporter, json, text: reporter.lines.join('\n'), warnings: reporter.warnings.join('\n') }
}

test('план без --apply ничего не меняет', async () => {
  const ws = await makeWorkspace()
  const before = fs.readFileSync(ws.sarjele)
  const r = await run(ws, [])
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.match(r.text, /■ PROIECT TEST \/ EL-1 \(Buc 2\) — ДОЗАПОЛНИТЬ блок/)
  assert.match(r.text, /■ PROIECT TEST \/ EL-2 \(Buc 4\) — СОЗДАТЬ блок/)
  assert.match(r.text, /пробный прогон: ничего не записано/)
  assert.deepEqual(fs.readFileSync(ws.sarjele), before)
  assert.ok(!fs.existsSync(path.join(ws.dir, 'backup')))
})

test('«Подробно» — кодами сообщений: на английском интерфейсе ни строки по-русски', async () => {
  const ws = await makeWorkspace()
  const lines: { level: TechLevel; msg: Message }[] = []
  const raw: string[] = []
  const sink: TextSink = { line: (text = '') => void raw.push(text), warn: (text) => void raw.push(text), msg: (level, msg) => void lines.push({ level, msg }) }
  const options = parseEngineOptions([ws.consum, ws.sarjele, ws.probe], ws.env, new Date(2026, 9, 19))
  assert.equal(await new SyncEngine(options, sink, new Date(2026, 9, 19)).run(), ENGINE_EXIT.ok)
  const english = lines.map((l) => formatIn('en', l.msg)).join('\n')
  assert.match(english, /■ PROIECT TEST \/ EL-2 \(Buc 4\) — CREATE block/)
  assert.match(english, /trial run: nothing written/)
  assert.doesNotMatch(english + raw.join('\n'), /[А-Яа-яЁё]/)
  assert.ok(lines.some((l) => l.level === 'plan'))
})

test('запись: блоки, ID в Consum, плавки, проверка после записи', async () => {
  const ws = await makeWorkspace()
  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.ok, r.warnings)
  assert.match(r.text, /✔ Sarjele обновлён \(блоков: 2, привязок: 2\)/)
  assert.match(r.text, /✔ Consum: записано ID — 2/)
  assert.match(r.text, /✔ Проверка после записи/)
  assert.equal(r.json?.verified, true)
  assert.equal(r.json?.wrote, true)
  assert.deepEqual(r.json?.blocks.map((b) => [b.element, b.mode, b.kg]), [['EL-1', 'fill', 300], ['EL-2', 'create', 200]])
  assert.deepEqual(r.json?.closed, ['H300'])
  assert.ok(r.json?.backup, 'метка бэкапа в итоге')
  assert.ok(r.json?.consumAfter, 'Consum после записи ID — для слежения')
  for (const kind of ['Consum', 'Probe', 'Sarjele']) assert.equal(fs.readdirSync(path.join(ws.dir, 'backup', 'Atelier', kind)).length, 1, `бэкап в backup/Atelier/${kind}`)

  const sj = await SarjeleBook.read(ws.sarjele)
  assert.equal(sj.used.get('H100'), 300)
  assert.equal(sj.used.get('H300'), 200)
  const ids = sj.blocks.filter((b) => b.sheet === PROJECT).map((b) => b.id).sort()
  assert.deepEqual(ids, ['PT-0001', 'PT-0002'])
  assert.equal(sj.registry.size, 2)

  const probe = await ProbeBook.read(ws.probe, { sheets: ['2026'], explicit: true, year: 2026 })
  assert.equal(probe.heats.get('H300')!.closed, true, 'H300 израсходована полностью — закрашена')
  assert.equal(probe.heats.get('H100')!.closed, false)

  const consum = await ConsumBook.read(ws.consum, () => PROJECT)
  assert.deepEqual(consum.items.map((i) => i.id).sort(), ['PT-0001', 'PT-0002'])
})

test('повторный прогон без изменений Consum ничего не пишет', async () => {
  const ws = await makeWorkspace()
  await run(ws, ['--apply'])
  const before = fs.statSync(ws.sarjele).mtimeMs
  const backups = fs.readdirSync(path.join(ws.dir, 'backup', 'Atelier', 'Sarjele')).length
  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.doesNotMatch(r.text, /Копия:/)
  assert.equal(fs.statSync(ws.sarjele).mtimeMs, before)
  assert.equal(fs.readdirSync(path.join(ws.dir, 'backup', 'Atelier', 'Sarjele')).length, backups)
})

test('расход в Consum вырос — блок дописывается, остаток пересчитывается', async () => {
  const ws = await makeWorkspace()
  await run(ws, ['--apply'])
  // ID уже в Consum: перепишем Consum с теми же ID, но большим расходом EL-1
  const consum = await ConsumBook.read(ws.consum, () => PROJECT)
  await writeConsum(ws.consum, [
    { name: 'EL-1', buc: 3, bob8: 450 },
    { name: 'EL-2', buc: 4, bar10: 200 },
  ])
  // вернуть ID в колонку (новая книга их не содержит)
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(ws.consum)
  const sheet = wb.getWorksheet('Decont Lunar')!
  for (const it of consum.items) sheet.getCell(it.row, 41).value = it.id
  await wb.xlsx.writeFile(ws.consum)

  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.ok, r.warnings)
  assert.match(r.text, /■ PROIECT TEST \/ EL-1 \(Buc 3\) — ИЗМЕНИТЬ блок/)
  const sj = await SarjeleBook.read(ws.sarjele)
  assert.equal(sj.used.get('H100'), 450)
  assert.equal(r.json?.verified, true)
})

test('Sarjele открыт в редакторе — запись отложена (код 3), файл не тронут', async () => {
  const ws = await makeWorkspace()
  const lock = path.join(ws.dir, '.~lock.Sarjele.xlsx#')
  fs.writeFileSync(lock, '')
  const before = fs.readFileSync(ws.sarjele)
  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.deferred)
  assert.match(r.warnings, /Запись отложена: «Sarjele\.xlsx» открыт/)
  assert.deepEqual(fs.readFileSync(ws.sarjele), before)
  assert.deepEqual(r.json!.deferred.map((d) => d.lockFile), [lock])
  // GUARD_OPEN_FILES=0 — пишет несмотря на замок
  const forced = await run(ws, ['--apply'], { GUARD_OPEN_FILES: '0' })
  assert.equal(forced.code, ENGINE_EXIT.ok)
  assert.match(forced.text, /✔ Sarjele обновлён/)
})

test('Consum открыт в Excel — Sarjele пишется, ID откладываются', async () => {
  const ws = await makeWorkspace()
  fs.writeFileSync(path.join(ws.dir, '~$Consum.xlsx'), '')
  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.deferred)
  assert.match(r.text, /✔ Sarjele обновлён/)
  assert.match(r.text, /Consum открыт — 2 ID будут записаны при следующем запуске/)
  const consum = await ConsumBook.read(ws.consum, () => PROJECT)
  assert.deepEqual(consum.items.map((i) => i.id), ['', ''])
})

test('откат возвращает файлы к бэкапу', async () => {
  const ws = await makeWorkspace()
  const original = fs.readFileSync(ws.sarjele)
  await run(ws, ['--apply'])
  const stamp = fs.readdirSync(path.join(ws.dir, 'backup', 'Atelier', 'Sarjele'))[0]!.split('_')[0]!
  const reporter = new MemorySink()
  const code = await new SyncEngine(parseEngineOptions(['--restore', stamp, ws.sarjele, ws.probe, ws.consum], ws.env), reporter).run()
  assert.equal(code, ENGINE_EXIT.ok)
  assert.match(reporter.lines.join('\n'), /Восстановлено состояние/)
  assert.deepEqual(fs.readFileSync(ws.sarjele), original)
})

test('links.json испорчен — прогон не выполняется, файлы не тронуты', async () => {
  const ws = await makeWorkspace()
  fs.writeFileSync(ws.links, '{ "PROIECT TEST|EL-2": "@skip", }')
  const before = fs.readFileSync(ws.sarjele)
  const r = await run(ws, ['--apply'])
  assert.equal(r.code, ENGINE_EXIT.error)
  assert.equal(r.json?.error?.code, 'error.linksBroken')
  assert.deepEqual(fs.readFileSync(ws.sarjele), before)
  fs.writeFileSync(ws.links, '["@skip"]')
  assert.equal((await run(ws, [])).json?.error?.code, 'error.linksNotObject')
})

test('links.json: @skip с BOM и в другом регистре, неверные строки — с предупреждением', async () => {
  const ws = await makeWorkspace()
  fs.writeFileSync(ws.links, '﻿{ "proiect test|el-2 ": " @SKIP ", "без черты": "@new", "PROIECT TEST|EL-1": 5 }')
  const r = await run(ws, [])
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.deepEqual(r.json?.skipped.map((s) => [s.element, s.reason.code]), [['EL-2', 'skip.manual']])
  assert.deepEqual(r.json?.warnings.map((w) => w.code), ['warn.linksBadKey', 'warn.linksBadValue'])
  assert.match(r.text, /■ PROIECT TEST \/ EL-1/)
})

test('links.json: блока с таким заголовком нет или команда неизвестна — элемент пропускается, нового блока нет', async () => {
  const ws = await makeWorkspace()
  fs.writeFileSync(ws.links, JSON.stringify({ 'PROIECT TEST|EL-1': 'EL-1 с опечаткой', 'PROIECT TEST|EL-2': '@neww' }))
  const r = await run(ws, [])
  assert.deepEqual(r.json?.skipped.map((s) => s.reason.code), ['skip.linkNotFound', 'skip.linkUnknown'])
  assert.equal(r.json?.blocks.length, 0)
})

test('Probe: шапка без регистра и диакритики, закрашивается та колонка «Sarja», из которой прочитана плавка', async () => {
  const ws = await makeWorkspace()
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet('2026')
  ;['Nr. Crt.', 'Cantitate', 'Șarja', 'Producător', 'Bobina', 'Bara', 'Sarja veche'].forEach((h, i) => (sheet.getCell(5, 1 + i).value = h))
  sheet.getCell(7, 1).value = 1
  sheet.getCell(7, 2).value = '500Kg'
  sheet.getCell(7, 3).value = 'H900'
  sheet.getCell(7, 4).value = 'ALFA'
  sheet.getCell(7, 5).value = 8
  sheet.getCell(7, 7).value = 'старая'
  await wb.xlsx.writeFile(ws.probe)

  const probe = await ProbeBook.read(ws.probe, { sheets: ['2026'], explicit: true, year: 2026 })
  assert.deepEqual(probe.warnings, [])
  assert.deepEqual({ ...probe.heats.get('H900'), rows: undefined }, { sarja: 'H900', producer: 'ALFA', dia: 8, form: 'Bobina', supplied: 500, rows: undefined, closed: false, order: 0 })

  const book = new ExcelJS.Workbook()
  await book.xlsx.readFile(ws.probe)
  probe.paint(book, new Set(['H900']), new Set())
  assert.ok(hasFill(book.getWorksheet('2026')!.getCell(7, 3), YELLOW), 'жёлтая — колонка плавок (C)')
  assert.ok(!hasFill(book.getWorksheet('2026')!.getCell(7, 7), YELLOW), 'вторая «Sarja…» правее не тронута')
  await book.xlsx.writeFile(ws.probe)
  const again = await ProbeBook.read(ws.probe, { sheets: ['2026'], explicit: true, year: 2026 })
  assert.equal(again.heats.get('H900')!.closed, true)
  assert.ok(again.journal.has('H900'))
})

test('сверка блока: снятие, прибавка в ту же плавку, новая строка после своего кода, строки с 0 кг убираются', () => {
  const rows = [
    { r: 4, model: 'A', sarja: 'H1', kg: 100 },
    { r: 5, model: 'B', sarja: 'H2', kg: 50 },
    { r: 6, model: 'C', sarja: 'H3', kg: 30 },
  ]
  const out = reconcileRows(rows, [{ row: { r: 5 }, take: 50 }], [{ model: 'A', sarja: 'H1', kg: 10 }, { model: 'A', sarja: 'H9', kg: 5 }], (a) => ({ model: a.model, sarja: a.sarja, kg: a.kg }))
  assert.deepEqual(out, [{ r: 4, model: 'A', sarja: 'H1', kg: 110 }, { model: 'A', sarja: 'H9', kg: 5 }, { r: 6, model: 'C', sarja: 'H3', kg: 30 }])
  assert.equal(rows[0]!.kg, 100, 'исходные строки не меняются')
})

test('Consum: листа нет — ошибка с кодом сообщения (текст по-русски для журнала)', async () => {
  const ws = await makeWorkspace()
  const consum = await ConsumBook.read(ws.consum, () => PROJECT)
  await assert.rejects(
    patchIds(ws.consum, { sheetName: 'Нет такого', col: consum.idColumn.col, header: null, ids: new Map(), look: consum.idColumn.look }),
    (e: unknown) => e instanceof MessageError && e.msg.code === 'error.noConsumSheet' && /нет листа «Нет такого»/.test(e.message),
  )
})

test('дата блока: без года — от даты прогона (позже неё — прошлый год), «206» — 2026, непонятный год — нет даты', async () => {
  const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d))
  const today = new Date(2026, 11, 3)
  assert.deepEqual(parseBlockDate('22.08', today), day(2026, 8, 22))
  assert.deepEqual(parseBlockDate('03.12', today), day(2026, 12, 3), 'сегодня — этот год')
  assert.deepEqual(parseBlockDate('15.12', today), day(2025, 12, 15), 'позже сегодня — прошлый год')
  assert.deepEqual(parseBlockDate('22.08', new Date(2027, 8, 1)), day(2027, 8, 22), 'год — от даты прогона, не 2026')
  assert.deepEqual(parseBlockDate('21.02.206', today), day(2026, 2, 21), 'пропущенная цифра года')
  assert.deepEqual(parseBlockDate('11.09.26', today), day(2026, 9, 11))
  assert.deepEqual(parseBlockDate('06,10,2025', today), day(2025, 10, 6))
  for (const bad of ['21.02.196', '21.02.026', 'REC_MB145', '7buc', '']) assert.equal(parseBlockDate(bad, today), null, bad)
  // дата прогона доходит до блоков Sarjele
  const ws = await makeWorkspace()
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(ws.sarjele)
  wb.getWorksheet(PROJECT)!.getCell('G2').value = '15.12'
  await wb.xlsx.writeFile(ws.sarjele)
  assert.deepEqual((await SarjeleBook.read(ws.sarjele, today)).blocks[0]!.date, day(2025, 12, 15))
  assert.deepEqual((await SarjeleBook.read(ws.sarjele, new Date(2026, 11, 20))).blocks[0]!.date, day(2026, 12, 15))
})

test('адрес ячейки не разобран — ошибка с кодом сообщения', () => {
  assert.throws(() => decodeRange('A1:??'), (e: unknown) => e instanceof MessageError && e.msg.code === 'error.cellRef' && e.msg.params?.ref === '??')
})

test('создание листов: Sarjele открыт или занят — листы не создаются, файл и бэкапы не тронуты; иначе — бэкап и лист', async () => {
  const ws = await makeWorkspace()
  const projects = [...(JSON.parse(ws.env.PROJECTS_CFG!) as object[]), { name: 'NOU', aliases: [], sheet: 'NOU', prefix: 'NU', enabled: true, create: true }]
  const env = { PROJECTS_CFG: JSON.stringify(projects) }
  const before = fs.readFileSync(ws.sarjele)
  const lock = path.join(ws.dir, '.~lock.Sarjele.xlsx#')
  fs.writeFileSync(lock, '')
  const open = await run(ws, ['--create-sheets', '--apply'], env)
  assert.equal(open.code, ENGINE_EXIT.error)
  assert.deepEqual(open.json?.error, { code: 'error.fileOpen', params: { file: 'Sarjele.xlsx' } })
  fs.rmSync(lock)
  const held = new FileLock(ws.sarjele)
  held.acquire()
  const busy = await run(ws, ['--create-sheets', '--apply'], env)
  held.release()
  assert.equal(busy.json?.error?.code, 'error.fileBusy')
  assert.deepEqual(fs.readFileSync(ws.sarjele), before)
  assert.ok(!fs.existsSync(path.join(ws.dir, 'backup')), 'бэкапа нет: запись не начиналась')
  const done = await run(ws, ['--create-sheets', '--apply'], env)
  assert.equal(done.code, ENGINE_EXIT.ok)
  assert.deepEqual(done.json?.sheets, ['NOU'])
  assert.ok((await SarjeleBook.read(ws.sarjele)).sheets.includes('NOU'))
  assert.equal(Backups.stamps({ file: ws.sarjele, kind: 'sarjele' }).length, 1)
})

test('откат: таблица открыта или занята — откат не выполняется, файлы не тронуты', async () => {
  const ws = await makeWorkspace()
  await run(ws, ['--apply'])
  const [stamp] = Backups.stamps({ file: ws.sarjele, kind: 'sarjele' })
  const written = fs.readFileSync(ws.sarjele)
  const restore = async () => {
    const jsonOut = path.join(ws.dir, `restore-${Date.now()}-${Math.random()}.json`)
    const code = await new SyncEngine(parseEngineOptions(['--restore', stamp!, ws.sarjele, ws.probe, ws.consum], { ...ws.env, JSON_OUT: jsonOut }), new MemorySink()).run()
    return { code, json: JSON.parse(fs.readFileSync(jsonOut, 'utf8')) as RunSummary }
  }
  const lock = path.join(ws.dir, '~$Probe.xlsx')
  fs.writeFileSync(lock, '')
  const open = await restore()
  assert.equal(open.code, ENGINE_EXIT.error)
  assert.deepEqual(open.json.error, { code: 'error.fileOpen', params: { file: 'Probe.xlsx' } })
  fs.rmSync(lock)
  const held = new FileLock(ws.consum)
  held.acquire()
  const busy = await restore()
  held.release()
  assert.equal(busy.json.error?.code, 'error.fileBusy')
  assert.deepEqual(fs.readFileSync(ws.sarjele), written)
  assert.deepEqual(Backups.stamps({ file: ws.sarjele, kind: 'sarjele' }), [stamp], 'состояние перед откатом не сохранялось')
  assert.equal((await restore()).code, ENGINE_EXIT.ok)
  assert.notDeepEqual(fs.readFileSync(ws.sarjele), written)
})

test('параметры не заданы — ошибка параметров в итоге', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-usage-'))
  const usage = async (argv: string[]) => {
    const jsonOut = path.join(dir, 'out.json')
    const sink = new MemorySink()
    const code = await new SyncEngine(parseEngineOptions(argv, { JSON_OUT: jsonOut }), sink).run()
    return { code, error: (JSON.parse(fs.readFileSync(jsonOut, 'utf8')) as RunSummary).error?.code, text: sink.lines.join('\n') }
  }
  assert.deepEqual(await usage(['--bridge', 'copy.xlsx']), { code: ENGINE_EXIT.error, error: 'error.bridgeUsage', text: '' })
  assert.deepEqual(await usage(['--laborator', 'L.xlsx']), { code: ENGINE_EXIT.error, error: 'error.labUsage', text: '' }, 'без --migrate / --read')
  assert.deepEqual(await usage(['--print']), { code: ENGINE_EXIT.error, error: 'error.betsyPrintUsage', text: '' })
  assert.deepEqual(await usage(['--restore', '--laborator']), { code: ENGINE_EXIT.error, error: 'error.labUsage', text: '' }, 'откат таблицы лаборатории — без таблицы')
  assert.equal((await usage(['C.xlsx'])).error, 'error.usage')
})
