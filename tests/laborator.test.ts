/**
 * Таблица лаборатории — как есть (.xlsx и .xls): прочность, бюллетень и дата результата в одной ячейке. Чтение
 * (`--laborator --read`): копия и последняя запись «Rc decofr.» с подписью лаборанта, таблица не меняется. Проверка
 * в «Хранилище» находит шапку так же, как движок; таблица, разделённая прежней миграцией, не читается — с причиной.
 * Таблица — как настоящая: заголовок, шапка в строке 5 с переносами, «Rc decofr.», «Rci transf.» и «Rc transf.»,
 * строка-брак, заготовленные строки без результатов, ячейки с опечатками.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { findHeader } from '../src/engine/laborator/LabHeader'
import { LaboratorBook, parseResult } from '../src/engine/laborator/LaboratorBook'
import { StorageService } from '../src/host/StorageService'
import { tableHead } from '../src/host/workbookHead'
import { ENGINE_EXIT, runOutcome } from '../src/shared/protocol'
import { labCells, runEngine, writeCells } from './fixtures'
import type { XlsValue } from './xlsWriter'

/** Форматы таблицы: книга Excel и Excel 97–2003. */
const FORMATS = ['xlsx', 'xls'] as const

/** Строки таблицы (с 6-й): результаты одной ячейкой, опечатки, брак, заготовка без результатов. */
const ROWS: Array<Record<string, XlsValue>> = [
  { A: new Date(Date.UTC(2026, 0, 8)), G: 'C40/50', H: '32.8\n1B/09.01.2026', I: '60.6\n3B/12.01.2026', J: '60.6\n3B/12.01.2026', K: '47.8\n1B/15.01.2026', L: 63.2, M: '1B/05.02.2026', N: 'ME5060' },
  { G: 'C35/45', H: '28\n13.01.2026', L: 56.2, M: '5B/09.02.2026', N: 'ME5060' },
  { G: 'C30/37', H: '37..5\n903B/09.09.2026', M: '891B/020.10.2026', N: 'ME 5060' },
  { G: 'C50/60', F: 'SERIA 32 REBUT', N: 'ME 5060' },
  { G: 'C40/50', H: '31.9\n15B/', M: 60.3 },
  // ниже — заготовленная строка без результатов (дата и добавка), как в настоящей таблице
  { A: new Date(Date.UTC(2026, 0, 20)), N: 'ME 5060' },
]

/** Папка с таблицей лаборатории формата `ext`. */
async function workspace(ext: (typeof FORMATS)[number], rows = ROWS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
  const file = path.join(dir, `Laborator.${ext}`)
  await writeCells(file, labCells(rows))
  return { dir, file }
}

const read = (f: { dir: string; file: string }, signature = '') => runEngine(f.dir, ['--laborator', '--read', f.file], signature ? { SIGNATURE: signature } : {})

/** Копии таблицы лаборатории. */
const backups = (dir: string) => (fs.existsSync(path.join(dir, 'backup', 'Laborator')) ? fs.readdirSync(path.join(dir, 'backup', 'Laborator')) : [])

test('разбор ячейки: прочность, бюллетень, дата; опечатки — не разбираются', () => {
  const cases: Array<[string, number | null, string | null, string | null]> = [
    ['33.3\n1158B/03.11.2026', 33.3, '1158B', '03.11.2026'],
    ['32.8\n1B/09.01.2026', 32.8, '1B', '09.01.2026'],
    ['28\n13.01.2026', 28, null, '13.01.2026'],
    ['31.9\n15B/', 31.9, '15B', null],
    ['33,5 \\ 7B / 1.2.26', 33.5, '7B', '01.02.2026'],
    ['33.3', 33.3, null, null],
  ]
  for (const [raw, value, bulletin, date] of cases) {
    const p = parseResult(raw)
    assert.ok(p, raw)
    assert.deepEqual([p.value, p.bulletin, p.date && p.date.toISOString().slice(0, 10).split('-').reverse().join('.')], [value, bulletin, date], raw)
  }
  for (const typo of ['37..5\n903B/09.09.2026', '31\n800B/18.08.02026', '34.8\n1145B/3 0.10.2026', 'C40/50']) assert.equal(parseResult(typo), null, typo)
})

for (const ext of FORMATS) {
  test(`шапка (.${ext}): проверка в «Хранилище» (первые строки) находит то же, что движок`, async () => {
    const f = await workspace(ext)
    const bytes = new Uint8Array(fs.readFileSync(f.file))
    const { header, decofr, transf, element } = (await LaboratorBook.open(bytes)).layout()
    assert.deepEqual(findHeader(await tableHead(bytes, 20)), { sheet: 0, header, decofr, transf, element })
    assert.deepEqual({ header, decofr, transf }, { header: 5, decofr: 8, transf: 10 })
    assert.deepEqual(element, { name: 3, symbol: 4, series: 6 })
    assert.deepEqual(await StorageService.labHeader(bytes), { row: 5, columns: 'Rc decofr. H · Rc transf. J' })
    assert.match((await new StorageService(...storageDeps()).checkFile('laborator', f.file)).msg.code, /^check\.labOk/)
  })

  test(`чтение (.${ext}): копия и последняя запись Rc decofr. из одной ячейки, таблица не меняется`, async () => {
    const f = await workspace(ext)
    const before = fs.readFileSync(f.file)
    const r = await read(f)
    assert.equal(r.code, ENGINE_EXIT.ok, r.text)
    assert.deepEqual(r.summary.lab, { row: 10, cell: 'H10', column: 'Rc decofr.', value: '31.9', bulletin: '15B', date: null, signature: null })
    assert.equal(runOutcome(r.summary, r.code), 'read')
    assert.equal(r.summary.wrote, false)
    assert.match(r.text, /Rc decofr\. — колонка H \(прочность, Nr\.bul\. и Data в одной ячейке\)/)
    assert.match(r.text, /Последняя запись — строка 10 \(H10\): Rc decofr\. 31\.9 · Nr\.bul\. 15B · Data —/)
    assert.match(r.text, /Подпись лаборанта не выбрана/)
    assert.deepEqual(fs.readFileSync(f.file), before, 'таблица не меняется')
    assert.equal(backups(f.dir).length, 1, 'копия — в любом случае')

    // лаборант дописал строку — она и есть последняя
    const next = await workspace(ext, [...ROWS, { H: '33.3\n1158B/03.11.2026' }])
    const signature = path.join(next.dir, 'laborator-1.png')
    fs.writeFileSync(signature, 'png')
    const again = await read(next, signature)
    assert.deepEqual(again.summary.lab, { row: 12, cell: 'H12', column: 'Rc decofr.', value: '33.3', bulletin: '1158B', date: '03.11.2026', signature: 'laborator-1.png' })
  })
}

test('чтение: последняя ячейка с опечаткой — её текст в прочности; подпись лаборанта пропала — предупреждение', async () => {
  const f = await workspace('xls', [...ROWS, { H: '37..5\n903B/09.09.2026' }])
  const r = await read(f, path.join(f.dir, 'нет.png'))
  assert.equal(r.code, ENGINE_EXIT.ok, r.text)
  assert.deepEqual(r.summary.lab, { row: 12, cell: 'H12', column: 'Rc decofr.', value: '37..5 903B/09.09.2026', bulletin: null, date: null, signature: null })
  assert.deepEqual(r.summary.warnings, [{ code: 'laborator.signatureMissing' }])
})

test('чтение: в таблице нет ни одной записи — «изменений нет»', async () => {
  const f = await workspace('xlsx', ROWS.map(({ H, ...rest }) => rest))
  const r = await read(f)
  assert.equal(r.code, ENGINE_EXIT.ok, r.text)
  assert.equal(r.summary.lab, null)
  assert.equal(runOutcome(r.summary, r.code), 'nothing')
})

test('таблица, разделённая прежней миграцией, и таблица без шапки — ошибка с причиной, но копия есть', async () => {
  for (const ext of FORMATS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
    const file = path.join(dir, `Laborator.${ext}`)
    // «Rc decofr. | Nr.bul. | Data» — как после прежней миграции
    await writeCells(file, { H5: 'Rc decofr.', I5: 'Nr.bul.', J5: 'Data', K5: 'Rci transf.\nNr.bul./\nData', H6: 33.3, I6: '1158B', J6: '03.11.2026' })
    const split = { code: 'laborator.split', params: { column: 'Rc decofr.' } }
    assert.deepEqual(await StorageService.labHeader(new Uint8Array(fs.readFileSync(file))), { error: split })
    const r = await read({ dir, file })
    assert.equal(r.code, ENGINE_EXIT.error)
    assert.deepEqual(r.summary.error, split)
    assert.equal(runOutcome(r.summary, r.code), 'failed')
    assert.equal(backups(dir).length, 1, 'копия сделана до разбора')

    await writeCells(file, { A1: 'Evidenta', H5: 'Rc', H6: '33.3\n1158B/03.11.2026' })
    const none = await read({ dir, file })
    assert.deepEqual(none.summary.error, { code: 'laborator.noHeader', params: { rows: 20 } })
  }
})

test('книга .xls, которую не прочитать: в «Хранилище» — причина', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-lab-'))
  const file = path.join(dir, 'Laborator.xls')
  await writeCells(file, labCells(ROWS))
  const broken = fs.readFileSync(file).subarray(0, 1024)
  assert.deepEqual(await StorageService.labHeader(new Uint8Array(broken)), { error: { code: 'xls.corrupt' } })
})

test('откат таблицы лаборатории к копии (.xls)', async () => {
  const f = await workspace('xls')
  const original = fs.readFileSync(f.file)
  const r = await read(f)
  await writeCells(f.file, labCells([...ROWS, { H: '40\n1300B/05.11.2026' }]))
  const back = await runEngine(f.dir, ['--restore', r.summary.backup!, '--laborator', f.file])
  assert.equal(back.code, ENGINE_EXIT.ok, back.text)
  assert.deepEqual(fs.readFileSync(f.file), original)
  assert.equal(backups(f.dir).length, 2, 'состояние перед откатом сохранено')
})

/** Зависимости `StorageService` для проверки файла на этом компьютере: настройки, Drive и журнал не нужны. */
function storageDeps(): ConstructorParameters<typeof StorageService> {
  const settings = { getSnapshot: () => ({}) } as unknown as ConstructorParameters<typeof StorageService>[0]
  return [settings, {} as ConstructorParameters<typeof StorageService>[1], {} as ConstructorParameters<typeof StorageService>[2]]
}
