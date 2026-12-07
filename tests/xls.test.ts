/**
 * Чтение книги .xls (`engine/XlsReader`): составной документ (мини-поток и сектора), общие строки с продолжениями
 * (строка рвётся посередине и меняет ширину символов), числа RK / MULRK / NUMBER, даты по формату, логические,
 * формулы с текстом, скрытый лист, первые строки; книга под паролем, Excel 95 и испорченный файл — ошибки с причиной.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageError } from '../src/shared/messages'
import { isXls, readXls } from '../src/engine/XlsReader'
import { xlsBytes, type XlsSheetSpec } from './xlsWriter'

const day = (d: number, m: number, y = 2026) => new Date(Date.UTC(y, m - 1, d))

/** Лист, похожий на таблицу лаборатории: шапка с переносами, результаты одной ячейкой, кириллица, числа, даты. */
const LAB: XlsSheetSpec = {
  name: 'Sheet1',
  cells: {
    A1: 'SOMACO GRUP PREFABRICATE SRL',
    H5: 'Rc decofr.\nNr.bul./\nData',
    J5: 'Rc transf.\nNr.bul./\nData',
    A6: day(2, 11),
    C6: 'PREDALE POD \nPO 08',
    D6: 'TIP 1',
    E6: 12,
    F6: 13,
    G6: 14,
    H6: '33.3\n1158B/03.11.2026',
    K6: 33.25,
    L6: 0.07,
    M6: -1234567,
    J7: { formula: '42.5\n1160B/03.11.2026' },
    N7: true,
    O7: false,
    B8: 'Плита перекрытия — серия №5',
  },
}

/** Что прочитано: строка → колонка → значение (даты — ISO). */
const plain = (rows: Map<number, Map<number, unknown>>) =>
  Object.fromEntries([...rows].map(([r, cells]) => [r, Object.fromEntries([...cells].map(([c, v]) => [c, v instanceof Date ? v.toISOString() : v]))]))

const EXPECTED = {
  1: { 1: 'SOMACO GRUP PREFABRICATE SRL' },
  5: { 8: 'Rc decofr.\nNr.bul./\nData', 10: 'Rc transf.\nNr.bul./\nData' },
  6: { 1: '2026-11-02T00:00:00.000Z', 3: 'PREDALE POD \nPO 08', 4: 'TIP 1', 5: 12, 6: 13, 7: 14, 8: '33.3\n1158B/03.11.2026', 11: 33.25, 12: 0.07, 13: -1234567 },
  7: { 10: '42.5\n1160B/03.11.2026', 14: true, 15: false },
  8: { 2: 'Плита перекрытия — серия №5' },
}

test('маленькая книга (мини-поток): строки, числа, даты, логические, формула с текстом', () => {
  const bytes = xlsBytes([LAB])
  assert.equal(isXls(bytes), true)
  const [sheet, ...rest] = readXls(bytes)
  assert.equal(rest.length, 0)
  assert.equal(sheet!.name, 'Sheet1')
  assert.equal(sheet!.hidden, false)
  assert.equal(sheet!.rowCount, 8)
  assert.deepEqual(plain(sheet!.rows), EXPECTED)
})

test('большая книга (сектора), общие строки с продолжениями: строка рвётся посередине, ширина меняется', () => {
  const cells: XlsSheetSpec['cells'] = { ...LAB.cells }
  // много строк: кириллица (широко), латиница (узко) и смешанные — остаток после разрыва может стать узким
  for (let r = 10; r < 400; r++) cells[`C${r}`] = r % 3 === 0 ? `Элемент №${r} PREDALE ${'x'.repeat(r % 17)}` : r % 3 === 1 ? `92/8752-P-1-${r}÷${r + 20}` : `Ж${'a'.repeat(r % 29)}\n${r}B/03.11.2026`
  for (const maxRecord of [8224, 97, 64]) {
    const [sheet, hidden] = readXls(xlsBytes([LAB, { name: 'Скрытый', hidden: true, cells: { B2: 'тайна', C3: -12345.5 } }].map((s, i) => (i ? s : { ...s, cells })), { maxRecord }))
    for (let r = 10; r < 400; r++) assert.equal(sheet!.rows.get(r)?.get(3), cells[`C${r}`], `C${r} при записи до ${maxRecord} байт`)
    assert.equal(sheet!.rows.get(6)?.get(8), '33.3\n1158B/03.11.2026')
    assert.deepEqual({ name: hidden!.name, hidden: hidden!.hidden, rows: plain(hidden!.rows) }, { name: 'Скрытый', hidden: true, rows: { 2: { 2: 'тайна' }, 3: { 3: -12345.5 } } })
  }
})

test('первые строки: дальше `maxRows` не читается', () => {
  const [sheet] = readXls(xlsBytes([LAB]), 5)
  assert.deepEqual(plain(sheet!.rows), { 1: EXPECTED[1], 5: EXPECTED[5] })
  assert.equal(sheet!.rowCount, 5)
})

test('книга под паролем, Excel 95 и испорченный файл — ошибка с причиной', () => {
  const code = (bytes: Uint8Array) => {
    try {
      readXls(bytes)
      return null
    } catch (e) {
      assert.ok(e instanceof MessageError, String(e))
      return e.msg.code
    }
  }
  assert.equal(code(xlsBytes([LAB], { encrypted: true })), 'xls.encrypted')
  assert.equal(code(xlsBytes([LAB], { stream: 'Book' })), 'xls.old')
  const good = xlsBytes([LAB])
  assert.equal(code(good.subarray(0, 1024)), 'xls.corrupt')
  assert.equal(code(new Uint8Array(600)), 'xls.corrupt')
  assert.equal(isXls(new TextEncoder().encode('PK\x03\x04 не .xls')), false)
})
