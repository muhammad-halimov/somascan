/**
 * Файлы: блокировка записи (в т. ч. брошенная), замки редакторов, бэкапы и откат.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Backups, DEFER_CODES, deferral, EditorLock, FAIL_CODES, FileBusyError, FileLock, guardedWrite, LOCK_STALE_MS, restoreArgs, stopMessage, type BackupFile } from '../src/engine/FileGuard'
import { SafeSave } from '../src/engine/SafeSave'
import { backupStamp, BEFORE_RESTORE, isBackupStamp, stampTime } from '../src/shared/backups'
import { formatRu, message, type Message } from '../src/shared/messages'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-io-'))

test('блокировка: вторая занята, после снятия — свободна', () => {
  const file = path.join(tmp(), 'Sarjele.xlsx')
  const a = new FileLock(file)
  a.acquire()
  assert.throws(() => new FileLock(file).acquire(), FileBusyError)
  a.release()
  const b = new FileLock(file)
  b.acquire()
  b.release()
  assert.ok(!fs.existsSync(`${file}.lock`))
})

test('брошенная блокировка: процесс завершился или прошло больше 10 минут', () => {
  const file = path.join(tmp(), 'Probe.xlsx')
  // процесса с таким номером нет
  fs.mkdirSync(`${file}.lock`)
  fs.writeFileSync(path.join(`${file}.lock`, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), at: Date.now() }))
  const lock = new FileLock(file)
  lock.acquire()
  assert.match(formatRu(lock.notes[0]!), /снята брошенная блокировка Probe\.xlsx\.lock \(прогон, который её взял, завершился\)/)
  lock.release()
  // папка прежней версии без owner.json, старше срока
  fs.mkdirSync(`${file}.lock`)
  const later = new FileLock(file, () => Date.now() + LOCK_STALE_MS + 60_000)
  later.acquire()
  assert.match(formatRu(later.notes[0]!), /старше 10 мин/)
  later.release()
})

test('живая блокировка этого же процесса не снимается', () => {
  const file = path.join(tmp(), 'C.xlsx')
  const a = new FileLock(file)
  a.acquire()
  assert.throws(() => new FileLock(file).acquire(), /сейчас записывает другой прогон/)
  a.release()
})

test('замки редакторов: `.~lock.…#` и `~$…`', () => {
  const dir = tmp()
  const file = path.join(dir, 'Sarjele.xlsx')
  assert.equal(EditorLock.find(file), null)
  fs.writeFileSync(path.join(dir, '.~lock.Sarjele.xlsx#'), '')
  assert.equal(EditorLock.find(file)?.lockFile, path.join(dir, '.~lock.Sarjele.xlsx#'))
  fs.writeFileSync(path.join(dir, '~$Probe.xlsx'), '')
  assert.deepEqual(EditorLock.openFiles([file, path.join(dir, 'Probe.xlsx'), path.join(dir, 'C.xlsx')]).map((x) => path.basename(x.lock.lockFile)), ['.~lock.Sarjele.xlsx#', '~$Probe.xlsx'])
})

test('бэкапы под одной меткой, список и откат', () => {
  const dir = tmp()
  const s: BackupFile = { file: path.join(dir, 'S.xlsx'), kind: 'sarjele' }
  const p: BackupFile = { file: path.join(dir, 'P.xlsx'), kind: 'probe' }
  fs.writeFileSync(s.file, 'v1')
  fs.writeFileSync(p.file, 'p1')
  new Backups(30).save([s, p], '2026-10-19T10-00-00-000Z')
  fs.writeFileSync(s.file, 'v2')
  assert.deepEqual(Backups.stamps(s), ['2026-10-19T10-00-00-000Z'])
  const r = Backups.restore('2026-10-19T10-00-00-000Z', [s, p], [], new Date(2026, 9, 19, 12))
  assert.equal(fs.readFileSync(s.file, 'utf8'), 'v1')
  assert.match(r.savedAs, /^before-restore-/)
  assert.equal(Backups.stamps(s).length, 2, 'состояние перед откатом тоже сохранено')
  assert.throws(() => Backups.restore('2020-01-01T00-00-00-000Z', [s, p]), /Нет копий для метки/)
})

test('бэкапы по рабочим местам: backup/Atelier/<таблица>, backup/Laborator; документы Betsy — backup/Betsy', () => {
  const dir = tmp()
  const tables: BackupFile[] = [
    { file: path.join(dir, 'Consum otel.xlsx'), kind: 'consum' },
    { file: path.join(dir, 'Probe otel.xlsx'), kind: 'probe' },
    { file: path.join(dir, 'Sarjele din elemente.xlsx'), kind: 'sarjele' },
    { file: path.join(dir, 'Laborator.xlsx'), kind: 'laborator' },
    { file: path.join(dir, 'Betsy report.docx'), kind: 'betsy' },
  ]
  for (const t of tables) fs.writeFileSync(t.file, t.kind)
  new Backups(30).save(tables, '2026-11-15T10-00-00-000Z')
  const list = (...parts: string[]) => fs.readdirSync(path.join(dir, 'backup', ...parts))
  assert.deepEqual(list().sort(), ['Atelier', 'Betsy', 'Laborator'])
  assert.deepEqual(list('Atelier').sort(), ['Consum', 'Probe', 'Sarjele'])
  assert.deepEqual(list('Atelier', 'Consum'), ['2026-11-15T10-00-00-000Z_Consum otel.xlsx'])
  assert.deepEqual(list('Laborator'), ['2026-11-15T10-00-00-000Z_Laborator.xlsx'])
  assert.deepEqual(list('Betsy'), ['2026-11-15T10-00-00-000Z_Betsy report.docx'])
})

test('копии прежних версий (общая папка backups) видны в списке и годятся для отката', () => {
  const dir = tmp()
  const s: BackupFile = { file: path.join(dir, 'S.xlsx'), kind: 'sarjele' }
  const p: BackupFile = { file: path.join(dir, 'P.xlsx'), kind: 'probe' }
  fs.writeFileSync(s.file, 'v2')
  fs.writeFileSync(p.file, 'p2')
  fs.mkdirSync(path.join(dir, 'backups'))
  for (const [name, text] of [['2026-10-01T08-00-00-000Z_S.xlsx', 'v1'], ['2026-10-01T08-00-00-000Z_P.xlsx', 'p1'], ['2026-09-01T08-00-00-000Z_Другой.xlsx', 'x']]) fs.writeFileSync(path.join(dir, 'backups', name!), text!)
  assert.deepEqual(Backups.stamps(s), ['2026-10-01T08-00-00-000Z'], 'только копии этой таблицы')
  Backups.restore('2026-10-01T08-00-00-000Z', [s, p])
  assert.equal(fs.readFileSync(s.file, 'utf8'), 'v1')
  assert.equal(fs.readFileSync(p.file, 'utf8'), 'p1')
  assert.equal(fs.readdirSync(path.join(dir, 'backup', 'Atelier', 'Sarjele')).length, 1, 'состояние перед откатом — уже в новой папке')
})

test('старые бэкапы удаляются', () => {
  const dir = tmp()
  const s: BackupFile = { file: path.join(dir, 'S.xlsx'), kind: 'sarjele' }
  fs.writeFileSync(s.file, 'x')
  new Backups(30).save([s], '2026-01-01T00-00-00-000Z')
  new Backups(30).save([s], '2026-10-19T00-00-00-000Z', Date.now() + 31 * 864e5)
  assert.deepEqual(Backups.stamps(s), [], 'копии «старше» 30 дней удалены вместе со свежей (её время — сейчас)')
})

test('метки бэкапов: время прогона и состояние перед откатом; файлы копий — аргументами команды отката', () => {
  const at = Date.UTC(2026, 9, 19, 14, 2, 11, 123)
  const stamp = backupStamp(new Date(at))
  assert.equal(stamp, '2026-10-19T14-02-11-123Z')
  assert.equal(Backups.stamp(new Date(at)), stamp)
  assert.equal(stampTime(stamp), at)
  assert.ok(isBackupStamp(stamp) && isBackupStamp(`${BEFORE_RESTORE}-${stamp}`))
  assert.ok(!isBackupStamp('Sarjele.xlsx'))
  assert.deepEqual(Backups.stampsOf([`${stamp}_S.xlsx`, 'чужой.txt', `${BEFORE_RESTORE}-${stamp}_S.xlsx`]), [`${BEFORE_RESTORE}-${stamp}`, stamp])
  assert.equal(restoreArgs([{ file: '/a/S.xlsx', kind: 'sarjele' }, { file: '/a/P.xlsx', kind: 'probe' }]), '"/a/S.xlsx" "/a/P.xlsx"')
  assert.equal(restoreArgs([{ file: '/a/L.xlsx', kind: 'laborator' }, { file: '/a/R.docx', kind: 'betsy' }]), '--laborator "/a/L.xlsx" --betsy "/a/R.docx"')
})

test('SafeSave: проверка не прошла — временный файл удалён, оригинал цел', async () => {
  const file = path.join(tmp(), 'R.docx')
  fs.writeFileSync(file, 'old')
  await assert.rejects(SafeSave.bytes(file, new Uint8Array([1, 2, 3]), async () => Promise.reject(new Error('не рапорт'))), /не рапорт/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'old')
  assert.ok(!fs.existsSync(`${file}.tmp`))
  // проверка по умолчанию: открывается как книга Excel
  await assert.rejects(SafeSave.bytes(file, Buffer.from('не книга')))
  assert.ok(!fs.existsSync(`${file}.tmp`))
  await SafeSave.bytes(file, Buffer.from('new'), async () => undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), 'new')
})

test('защищённая запись: файл открыт, занят или изменился — запись не выполняется; иначе — под блокировкой', async () => {
  const dir = tmp()
  const file = path.join(dir, 'S.xlsx')
  fs.writeFileSync(file, 'v1')
  const notes: Message[] = []
  const options = { guardOpenFiles: true, note: (m: Message) => void notes.push(m) }
  let writes = 0
  const write = async () => {
    writes++
    assert.ok(fs.existsSync(`${file}.lock`), 'пишется под блокировкой')
    return 'готово'
  }
  const editor = path.join(dir, '~$S.xlsx')
  fs.writeFileSync(editor, '')
  const open = await guardedWrite([{ file, before: fs.statSync(file) }], options, write)
  assert.ok(!open.done && open.stop.kind === 'open')
  assert.deepEqual(stopMessage(open.stop, FAIL_CODES), message('error.fileOpen', { file: 'S.xlsx' }))
  assert.deepEqual(deferral(open.stop, DEFER_CODES).entry, { file: 'S.xlsx', reason: message('warn.deferredOpen', { file: 'S.xlsx' }), lockFile: editor })
  assert.equal((await guardedWrite([{ file }], { ...options, guardOpenFiles: false }, write)).done, true, 'без защиты открытых файлов — пишется')
  fs.rmSync(editor)
  const held = new FileLock(file)
  held.acquire()
  const busy = await guardedWrite([{ file }], options, write)
  held.release()
  assert.ok(!busy.done && busy.stop.kind === 'busy')
  const deferred = deferral(busy.stop, DEFER_CODES)
  assert.equal(deferred.entry.reason.code, 'lock.busyHere', 'в итоге — сама блокировка')
  assert.equal(deferred.warning.code, 'warn.deferredBusy')
  const before = fs.statSync(file)
  fs.writeFileSync(file, 'v2 — сохранили во время прогона')
  const changed = await guardedWrite([{ file, before }], options, write)
  assert.ok(!changed.done && changed.stop.kind === 'changed')
  assert.ok(!fs.existsSync(`${file}.lock`), 'блокировка снята')
  assert.deepEqual(await guardedWrite([{ file, before: fs.statSync(file) }], options, write), { done: true, value: 'готово' })
  assert.equal(writes, 2)
  assert.deepEqual(notes, [])
})
