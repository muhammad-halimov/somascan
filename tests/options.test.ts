/**
 * Параметры движка из командной строки и окружения.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import { ENGINE_ENV, ENGINE_FLAG } from '../src/shared/protocol'
import { DEFAULT_SETTINGS } from '../src/shared/settings'

test('синхронизация: файлы, флаги, окружение', () => {
  const o = parseEngineOptions(['--apply', 'C.xlsx', 'S.xlsx', 'P.xlsx'], { RULE: 'oldest', GUARD_OPEN_FILES: '0' }, new Date(2026, 0, 5))
  assert.equal(o.command, 'sync')
  assert.equal(o.apply, true)
  assert.deepEqual([o.consum, o.sarjele, o.probe], ['C.xlsx', 'S.xlsx', 'P.xlsx'])
  assert.equal(o.rule, 'oldest')
  assert.equal(o.guardOpenFiles, false)
  assert.deepEqual(o.probeSheets, ['2026'])
  assert.equal(o.probeSheetsExplicit, false)
})

test('команды: --scan, --create-sheets', () => {
  assert.equal(parseEngineOptions(['--scan', 'C', 'S', 'P'], {}).command, 'scan')
  assert.equal(parseEngineOptions(['--create-sheets', 'C', 'S', 'P'], {}).command, 'create-sheets')
  assert.equal(parseEngineOptions(['C', 'S', 'P'], {}).command, 'sync')
})

test('откат: метка, Sarjele, Probe и Consum', () => {
  const o = parseEngineOptions(['--restore', '2026-10-19T10-00-00-000Z', 'S.xlsx', 'P.xlsx', 'C1.xlsx', 'C2.xlsx'], {})
  assert.equal(o.command, 'restore')
  assert.deepEqual(o.restore, { stamp: '2026-10-19T10-00-00-000Z', consums: ['C1.xlsx', 'C2.xlsx'], lab: false })
  assert.equal(o.sarjele, 'S.xlsx')
  const list = parseEngineOptions(['--restore', 'S.xlsx', 'P.xlsx'], {})
  assert.equal(list.restore?.stamp, null, 'без метки — список копий')
})

test('испорченный JSON в окружении — значения по умолчанию', () => {
  const o = parseEngineOptions(['C', 'S', 'P'], { PROJECTS_CFG: '{', ACTIVE_SOURCES: '[' })
  assert.deepEqual(o.projects, [])
  assert.deepEqual([...o.activeSources!], [])
})

test('таблица лаборатории: только чтение (без --read таблица не задана) и откат с --laborator', () => {
  const m = parseEngineOptions(['--laborator', 'L.xls'], {})
  assert.equal(m.command, 'lab-read')
  assert.equal(m.lab, '', 'без --read — ошибка использования')
  assert.equal(m.migrateOnly, false)
  const r = parseEngineOptions(['--restore', '2026-11-15T10-00-00-000Z', '--laborator', 'L.xlsx'], {})
  assert.equal(r.command, 'restore')
  assert.deepEqual(r.restore, { stamp: '2026-11-15T10-00-00-000Z', consums: [], lab: true })
  assert.equal(r.lab, 'L.xlsx')
  assert.equal(parseEngineOptions(['C', 'S', 'P'], {}).lab, '')
})

test('чтение таблицы лаборатории: --laborator --read, подпись — из SIGNATURE', () => {
  const o = parseEngineOptions(['--laborator', '--read', 'L.xlsx'], { SIGNATURE: '/data/signatures/laborator-1.png' })
  assert.equal(o.command, 'lab-read')
  assert.equal(o.apply, false)
  assert.equal(o.lab, 'L.xlsx')
  assert.equal(o.signature, '/data/signatures/laborator-1.png')
  assert.equal(parseEngineOptions(['--laborator', '--read', 'L.xlsx'], {}).signature, '')
})

test('цех: --migrate — только привязка ID; флаги и переменные — из таблиц протокола', () => {
  const o = parseEngineOptions([ENGINE_FLAG.migrate, 'C', 'S', 'P'], { [ENGINE_ENV.links]: '/l.json', [ENGINE_ENV.jsonOut]: '/o.json' })
  assert.equal(o.command, 'sync')
  assert.equal(o.migrateOnly, true)
  assert.equal(o.linksFile, '/l.json')
  assert.equal(o.jsonOut, '/o.json')
  assert.deepEqual([o.betsyDir, o.lab], ['', ''])
})

test('BACKUP_DAYS и RULE: не число или неизвестное правило — как в настройках по умолчанию', () => {
  assert.equal(parseEngineOptions(['C', 'S', 'P'], { BACKUP_DAYS: '14' }).backupDays, 14)
  for (const raw of [undefined, '', 'abc', '0', '-3']) assert.equal(parseEngineOptions(['C', 'S', 'P'], { BACKUP_DAYS: raw }).backupDays, DEFAULT_SETTINGS.backupDays, String(raw))
  assert.equal(parseEngineOptions(['C', 'S', 'P'], { RULE: 'oldest' }).rule, 'oldest')
  assert.equal(parseEngineOptions(['C', 'S', 'P'], { RULE: 'newest' }).rule, DEFAULT_SETTINGS.rule)
})

test('печать из Betsy: директория рапортов и, если задана, таблица лаборатории', () => {
  const p = parseEngineOptions(['--print', '/r'], {})
  assert.deepEqual([p.command, p.apply, p.betsyDir, p.lab], ['betsy-print', false, '/r', ''])
  const full = parseEngineOptions(['--print', '--apply', '/r', '/t/L.xlsx'], {})
  assert.deepEqual([full.command, full.apply, full.betsyDir, full.lab], ['betsy-print', true, '/r', '/t/L.xlsx'])
})

test('откат: метка состояния перед откатом тоже узнаётся', () => {
  const o = parseEngineOptions(['--restore', 'before-restore-2026-10-19T10-00-00-000Z', 'S.xlsx', 'P.xlsx'], {})
  assert.equal(o.restore?.stamp, 'before-restore-2026-10-19T10-00-00-000Z')
  assert.equal(o.sarjele, 'S.xlsx')
})
