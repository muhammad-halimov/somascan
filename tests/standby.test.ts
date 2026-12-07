/**
 * Запасной запуск печати из Betsy: движок запускается, пока оператор читает вопрос «Напечатать?», готовится, только
 * читая Betsy, и ждёт разрешения (`ENGINE_GO`). Проверки — без Windows и без Betsy: команды stdin, шаги
 * `BetsyPrinter` с подделкой Betsy, `EngineRunner` с подделкой движка, `SyncService` с подделкой запуска.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { CancelledError, hostCommands } from '../src/engine/Cancel'
import { parseEngineOptions } from '../src/engine/EngineOptions'
import type { BetsyDesk } from '../src/engine/betsy/print/BetsyDesk'
import { BetsyPrinter } from '../src/engine/betsy/print/BetsyPrinter'
import { MemorySink, RunReport } from '../src/engine/RunReport'
import { SyncEngine } from '../src/engine/SyncEngine'
import { EngineRunner, GO_ACK_MS } from '../src/host/EngineRunner'
import { MessageError } from '../src/shared/messages'
import { ENGINE_CANCEL, ENGINE_EXIT, ENGINE_FLAG, ENGINE_GO, ENGINE_GO_ACK, TECH_MARK } from '../src/shared/protocol'
import { DEFAULT_SETTINGS, parseSettings } from '../src/shared/settings'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Несколько оборотов очереди событий: обещания подделок успевают выполниться. */
const tick = async (n = 20) => {
  for (let k = 0; k < n; k++) await new Promise((r) => setImmediate(r))
}
/** Ждёт условия (не дольше 5 с): процессы подделок запускаются не мгновенно. */
async function until(done: () => boolean): Promise<void> {
  for (let k = 0; k < 500 && !done(); k++) await wait(10)
  assert.ok(done(), 'условие не наступило за 5 с')
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ── команды главного процесса (stdin движка) ──────────────────────────────────

test('параметры: --standby — запасной запуск; без него — обычный', () => {
  assert.equal(parseEngineOptions(['--print', '--apply', '/r', ENGINE_FLAG.standby], {}).standby, true)
  const plain = parseEngineOptions(['--print', '--apply', '/r'], {})
  assert.equal(plain.standby, false)
  assert.equal(parseEngineOptions(['--print', '--apply', '/r', ENGINE_FLAG.standby], {}).betsyDir, '/r', 'флаг — не путь')
})

test('stdin движка: «go» разрешает запасной запуск один раз и подтверждается; «cancel» отменяет; без запасного запуска «go» — не команда', async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  let acks = 0
  const host = hostCommands(input, true, () => void acks++)
  let allowed = false
  void host.go.then(() => (allowed = true))
  input.write('noise\n')
  await tick()
  assert.deepEqual([allowed, acks, host.signal.aborted], [false, 0, false])
  // команда может прийти по частям
  input.write('g')
  input.write(`o\n${ENGINE_GO}\n`)
  await tick()
  assert.deepEqual([allowed, acks, host.signal.aborted], [true, 1, false], 'разрешение — один раз')
  input.write(`${ENGINE_CANCEL}\n`)
  await tick()
  assert.equal(host.signal.aborted, true)

  const plain = new PassThrough() as unknown as NodeJS.ReadStream
  const usual = hostCommands(plain, false, () => assert.fail('не запасной запуск'))
  plain.write(`${ENGINE_GO}\n`)
  await tick()
  assert.equal(usual.signal.aborted, false)
})

test('stdin движка закрыт: до разрешения — запасной запуск отменён (главного процесса нет), после — прогон идёт дальше', async () => {
  const orphan = new PassThrough() as unknown as NodeJS.ReadStream
  const lost = hostCommands(orphan, true)
  orphan.end()
  await tick()
  assert.equal(lost.signal.aborted, true)

  const started = new PassThrough() as unknown as NodeJS.ReadStream
  const going = hostCommands(started, true)
  started.write(`${ENGINE_GO}\n`)
  await tick()
  started.end()
  await tick()
  assert.equal(going.signal.aborted, false)

  const usual = new PassThrough() as unknown as NodeJS.ReadStream
  const plain = hostCommands(usual)
  usual.end()
  await tick()
  assert.equal(plain.signal.aborted, false, 'обычный прогон закрытый stdin не отменяет')

  // stdin оборвался ошибкой, а не концом: для запасного запуска это то же самое
  const broken = new PassThrough() as unknown as NodeJS.ReadStream
  const failed = hostCommands(broken, true)
  broken.destroy(new Error('EPIPE'))
  await tick()
  assert.equal(failed.signal.aborted, true)
})

test('итог запасного запуска пишется, только если он получил разрешение: отменённый до него файла не оставляет', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-standby-json-'))
  const engine = (go: Promise<void>, signal: AbortSignal, out: string) =>
    new SyncEngine(parseEngineOptions(['--laborator', '--read', path.join(dir, 'нет.xlsx'), ENGINE_FLAG.standby], { JSON_OUT: out }), new MemorySink(), new Date(), signal, go)

  const dropped = path.join(dir, 'dropped.json')
  const cancel = new AbortController()
  const waiting = engine(new Promise(() => undefined), cancel.signal, dropped).run()
  await tick()
  cancel.abort()
  assert.equal(await waiting, ENGINE_EXIT.cancelled)
  assert.equal(fs.existsSync(dropped), false, 'итог несостоявшегося прогона никто не прочтёт')

  const taken = path.join(dir, 'taken.json')
  assert.equal(await engine(Promise.resolve(), new AbortController().signal, taken).run(), ENGINE_EXIT.error, 'таблицы нет — прогон неудачен, но он был')
  assert.equal(fs.existsSync(taken), true)
})

test('настоящий движок запасным запуском: прогон кончился неудачей до разрешения — процесс завершается сам, «начинай» уже не подтверждает', { skip: process.platform === 'win32' }, async () => {
  // вне Windows печать из Betsy отказывает сразу (драйвера окон нет) — как запасной движок, у которого драйвер не поднялся
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-standby-real-'))
  const out = path.join(dir, 'out.json')
  const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx')
  const child = spawn(tsx, ['--tsconfig', 'tsconfig.node.json', 'src/engine/main.ts', '--print', '--apply', dir, ENGINE_FLAG.standby], { env: { ...process.env, JSON_OUT: out }, stdio: ['pipe', 'pipe', 'pipe'] })
  let text = ''
  child.stdout.on('data', (c: Buffer) => (text += c))
  child.stdin.on('error', () => undefined)
  // «начинай» приходит, когда прогон уже кончился: подтверждать нечего
  const late = setTimeout(() => child.stdin.write(`${ENGINE_GO}\n`), 4000)
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
  clearTimeout(late)
  assert.equal(code, ENGINE_EXIT.error, 'не ждёт разрешения, которого для него уже не будет')
  assert.ok(text.includes('tech.engine'))
  assert.ok(!text.includes(ENGINE_GO_ACK))
  assert.equal(fs.existsSync(out), false)
})

// ── печать: подготовка и ожидание подтверждения ───────────────────────────────

/** Подделка Betsy: ничего не выделено (печать кончается на шаге «Выделение»); `prepare` — по `prepare`. */
function fakeDesk(prepare: (confirmed: () => boolean) => Promise<void> = async () => undefined) {
  const calls: string[] = []
  const desk: BetsyDesk = {
    prepare: async (confirmed) => (calls.push('prepare'), prepare(confirmed)),
    hold: async () => void calls.push('hold'),
    release: async () => void calls.push('release'),
    attach: async () => (calls.push('attach'), { title: 'BETSY.NET', pid: 42 }),
    preflight: async () => void calls.push('preflight'),
    focus: async () => (calls.push('focus'), true),
    selection: async () => (calls.push('selection'), { pcs: 0, text: 'Pcs: 0' }),
    boardForPrint: async () => assert.fail('доска не читается'),
    visibleBoard: async () => assert.fail('доска не читается'),
    report: async () => assert.fail('отчёты не читаются'),
    setTemplate: async () => assert.fail('шаблон не выбирается'),
    printDocx: async () => assert.fail('печати нет'),
    closePopups: async () => void calls.push('closePopups'),
    centerCursor: async () => void calls.push('center'),
    close: () => void calls.push('close'),
  }
  return { desk, calls }
}

function printer(desk: BetsyDesk, standby: Promise<void> | null, signal?: AbortSignal) {
  const sink = new MemorySink()
  const report = new RunReport(sink, 'betsy-print', true)
  const p = new BetsyPrinter({ dir: os.tmpdir(), apply: true, backupDays: 30, signatures: { inspector: '', atelier: '' }, lab: '', labSignature: '', standby }, report, 'stamp', signal, async () => desk)
  return { p, sink }
}

const noSelection = (e: unknown) => e instanceof MessageError && e.msg.code === 'betsyPrint.noSelection'
/** Всё, что печать делает с Betsy после подтверждения, когда ничего не выделено. */
const LIVE = ['hold', 'center', 'attach', 'preflight', 'focus', 'selection', 'closePopups', 'center', 'release', 'close']

test('запасной запуск: до подтверждения — только подготовка; после — мышь, курсор и шаги печати', async () => {
  const { desk, calls } = fakeDesk()
  let go: () => void = () => undefined
  const { p, sink } = printer(desk, new Promise((r) => (go = r)))
  const run = p.run()
  await tick()
  assert.deepEqual(calls, ['prepare'], 'до подтверждения — ни мыши, ни курсора, ни окна вперёд')
  go()
  await assert.rejects(run, noSelection)
  assert.deepEqual(calls, ['prepare', ...LIVE])
  // шаги — в «Подробно» со своей длительностью: подготовка, ожидание подтверждения, затем печать
  assert.match(sink.lines.join('\n'), /» Заранее:[^\n]*\n   \(\d+\.\d с\)\n» Ожидание подтверждения записи\n   \(\d+\.\d с\)\n» Окно Betsy/)
})

test('запасной запуск не подтверждён (отмена или закрытый stdin): Betsy не тронут — ни Esc, ни курсора; связь с окнами закрыта', async () => {
  const { desk, calls } = fakeDesk()
  const cancel = new AbortController()
  const { p } = printer(desk, new Promise(() => undefined), cancel.signal)
  const run = p.run()
  await tick()
  cancel.abort()
  await assert.rejects(run, CancelledError)
  assert.deepEqual(calls, ['prepare', 'close'])
})

test('подтверждено посреди подготовки: начатый вызов доводится, мышь блокируется только после него', async () => {
  const seen: boolean[] = []
  let finishCall: () => void = () => undefined
  const { desk, calls } = fakeDesk(async (confirmed) => {
    seen.push(confirmed())
    // вызов драйвера в полёте
    await new Promise<void>((r) => (finishCall = r))
    seen.push(confirmed())
  })
  let go: () => void = () => undefined
  const { p } = printer(desk, new Promise((r) => (go = r)))
  const run = p.run()
  await tick()
  go()
  await tick()
  assert.deepEqual(calls, ['prepare'], 'пока идёт начатый вызов подготовки, мышь не блокируется')
  finishCall()
  await assert.rejects(run, noSelection)
  assert.deepEqual(seen, [false, true], 'подготовка узнаёт о подтверждении и новых шагов не начинает')
  assert.equal(calls[1], 'hold')
})

test('сторож шагов: ожидание подтверждения — без срока; зависшая подготовка — ошибка, Betsy не тронут', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const a = fakeDesk()
  let go: () => void = () => undefined
  const waiting = printer(a.desk, new Promise((r) => (go = r)))
  const run = waiting.p.run()
  await tick()
  t.mock.timers.tick(3_600_000)
  await tick()
  assert.deepEqual(a.calls, ['prepare'], 'час ожидания — не «Betsy завис»')
  go()
  await assert.rejects(run, noSelection)

  const b = fakeDesk(() => new Promise(() => undefined))
  const hung = printer(b.desk, new Promise(() => undefined))
  const second = hung.p.run()
  await tick()
  t.mock.timers.tick(91_000)
  await assert.rejects(second, (e) => e instanceof MessageError && e.msg.code === 'betsyPrint.timeout' && (e.msg.params?.step as { code: string }).code === 'betsyPrint.step.prepare')
  assert.deepEqual(b.calls, ['prepare', 'close'])
})

test('без запасного запуска печать идёт, как прежде: подготовки нет', async () => {
  const { desk, calls } = fakeDesk()
  const { p } = printer(desk, null)
  await assert.rejects(p.run(), noSelection)
  assert.deepEqual(calls, LIVE)
})

// ── главный процесс: запасной движок ──────────────────────────────────────────

/**
 * Подделка движка (`sync.mjs`): пишет в файл `MARK` свой процесс и как запущен; запасной (`--standby`) ждёт «go»
 * (подтверждает его, кроме `FAKE=deaf`), «cancel» или конец stdin. `FAKE`: `slow` — поздно читает stdin, `die` —
 * падает, не дождавшись, `fail` — его прогон кончается неудачей до разрешения (как у настоящего: процесс завершается
 * сам, stdin его не держит), `long` — работает 400 мс.
 */
const FAKE_ENGINE = `
import fs from 'node:fs'
const args = process.argv.slice(2)
const standby = args.includes('${ENGINE_FLAG.standby}')
const fake = process.env.FAKE ?? ''
const finish = (code, summary) => {
  if (process.env.JSON_OUT) fs.writeFileSync(process.env.JSON_OUT, JSON.stringify(summary))
  process.exitCode = code
}
console.log('${TECH_MARK}' + JSON.stringify({ level: 'info', msg: { code: 'tech.engine' } }))
if (process.env.MARK) fs.appendFileSync(process.env.MARK, process.pid + ' ' + (standby ? 'standby' : 'cold') + '\\n')
if (!standby) {
  console.log('   cold run ' + args.join(' '))
  if (fake === 'long') await new Promise((r) => setTimeout(r, 400))
  finish(0, { how: 'cold', args })
} else {
  if (fake === 'slow') await new Promise((r) => setTimeout(r, 300))
  const input = process.stdin
  let buffer = ''
  let go, cancel
  const gone = new Promise((r) => (go = r))
  const cancelled = new Promise((r) => (cancel = r))
  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    buffer += chunk
    const lines = buffer.split('\\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim() === '${ENGINE_CANCEL}') cancel('cancel')
      if (line.trim() === '${ENGINE_GO}' && fake !== 'deaf') (console.log('${ENGINE_GO_ACK}'), go())
    }
  })
  input.on('end', () => cancel('eof'))
  console.log('   prepared')
  if (fake === 'die') setTimeout(() => (console.error('driver died'), process.exit(1)), 100)
  if (fake === 'fail') {
    console.log('   driver did not start')
    process.exitCode = 1
    input.unref?.()
    input.pause()
    await new Promise(() => undefined)
  }
  const what = await Promise.race([cancelled, gone.then(() => 'go')])
  if (what !== 'go') {
    input.unref?.()
    finish(4, { how: 'dropped:' + what })
  } else {
    console.log('   run after go')
    const late = await Promise.race([cancelled, new Promise((r) => setTimeout(() => r('done'), fake === 'long' ? 400 : 30))])
    input.unref?.()
    input.pause()
    if (late === 'done') finish(0, { how: 'standby', args })
    else finish(4, { how: 'cancelled' })
  }
}
`

const ARGS = ['--print', '--apply', '/r/Rapoarte']

function runnerSetup(fake = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-standby-'))
  fs.writeFileSync(path.join(dir, 'sync.mjs'), FAKE_ENGINE)
  const mark = path.join(dir, 'pids.txt')
  const state = { ...DEFAULT_SETTINGS }
  const lines: string[] = []
  const events: string[] = []
  const journal = {
    event: (_l: string, m: { code: string }) => void events.push(m.code),
    runMessage: (_r: unknown, _l: string, m: { code: string }) => void lines.push(`msg:${m.code}`),
    runLine: (_r: unknown, _l: string, text: string) => void lines.push(text.trim()),
  }
  const runner = new EngineRunner({ engine: dir, data: dir, linksFile: path.join(dir, 'links.json') } as never, { getSnapshot: () => state, consumFiles: () => [] } as never, journal as never)
  const env = { MARK: mark, FAKE: fake }
  const pids = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').trim().split('\n').map((l) => ({ pid: Number(l.split(' ')[0]), how: l.split(' ')[1] })) : [])
  const outs = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`somasync-run-${process.pid}-`))
  return { runner, env, lines, events, state, pids, outs, run: { id: 1 } as never }
}

test('запасной движок берётся прогоном: накопленный вывод — в прогон, процесс один, итог — из его файла; выхода из программы он не держит', async () => {
  const { runner, env, lines, pids, run } = runnerSetup()
  runner.standby(ARGS, env)
  assert.equal(runner.active, false, 'запасной движок — не прогон')
  await until(() => pids().length === 1)
  await wait(100)
  assert.deepEqual(lines, [], 'до прогона вывод копится')
  const r = await runner.runJson<{ how: string; args: string[] }>(ARGS, env, run, true, true)
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.equal(r.json?.how, 'standby')
  assert.ok(r.json?.args.includes(ENGINE_FLAG.standby))
  assert.deepEqual(lines, ['msg:tech.engine', 'prepared', 'run after go'], 'подтверждение запуска в журнал не идёт')
  assert.deepEqual(pids().map((p) => p.how), ['standby'])
  assert.equal(runner.active, false)
})

test('подтверждено раньше, чем движок начал читать stdin: разрешение не теряется', async () => {
  const { runner, env, lines, pids, run } = runnerSetup('slow')
  runner.standby(ARGS, env)
  const r = await runner.runJson<{ how: string }>(ARGS, env, run, true, true)
  assert.equal(r.json?.how, 'standby')
  assert.equal(pids().length, 1)
  assert.deepEqual(lines, ['msg:tech.engine', 'prepared', 'run after go'])
})

test('запись не подтверждена: запасной движок закрыт, файла итога нет, в журнале ничего', async () => {
  const { runner, env, lines, events, pids, outs } = runnerSetup()
  const before = outs()
  runner.standby(ARGS, env)
  await until(() => pids().length === 1)
  const { pid } = pids()[0]!
  runner.dropStandby()
  await until(() => !alive(pid))
  await wait(50)
  assert.deepEqual(lines, [])
  assert.deepEqual(events, [])
  assert.deepEqual(outs(), before)
})

test('настройки изменились, пока оператор читал вопрос: запасной движок не подходит — закрыт, запуск обычный', async () => {
  const { runner, env, lines, state, pids, run } = runnerSetup()
  runner.standby(ARGS, env)
  await until(() => pids().length === 1)
  state.backupDays = 7
  const r = await runner.runJson<{ how: string }>(ARGS, env, run, true, true)
  assert.equal(r.json?.how, 'cold')
  assert.deepEqual(lines, ['msg:tech.engine', `cold run ${ARGS.join(' ')}`])
  const [spare, cold] = pids() as [{ pid: number; how: string }, { pid: number; how: string }]
  assert.deepEqual([spare.how, cold.how], ['standby', 'cold'])
  await until(() => !alive(spare.pid))
})

test('запасной движок упал, не дождавшись: запуск обычный, его вывод в прогон не попадает', async () => {
  const { runner, env, lines, events, pids, run } = runnerSetup('die')
  runner.standby(ARGS, env)
  await until(() => pids().length === 1 && !alive(pids()[0]!.pid))
  await wait(50)
  const r = await runner.runJson<{ how: string }>(ARGS, env, run, true, true)
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.equal(r.json?.how, 'cold')
  assert.deepEqual(lines, ['msg:tech.engine', `cold run ${ARGS.join(' ')}`])
  assert.deepEqual(events, [])
})

test('прогон запасного движка кончился неудачей до подтверждения: он завершился сам — запуск обычный, старая ошибка не итог печати', async () => {
  const { runner, env, lines, events, pids, run } = runnerSetup('fail')
  runner.standby(ARGS, env)
  await until(() => pids().length === 1 && !alive(pids()[0]!.pid))
  const r = await runner.runJson<{ how: string }>(ARGS, { ...env }, run, true, true)
  assert.equal(r.code, ENGINE_EXIT.ok)
  assert.equal(r.json?.how, 'cold')
  assert.deepEqual(lines, ['msg:tech.engine', `cold run ${ARGS.join(' ')}`])
  assert.deepEqual(events, [])
})

test('запасной движок не подтвердил запуск за срок: закрыт, его вывод отброшен; обычный запускается, когда того уже нет', async () => {
  const { runner, env, lines, pids, run } = runnerSetup('deaf')
  runner.standby(ARGS, env)
  await until(() => pids().length === 1)
  const started = Date.now()
  const r = await runner.runJson<{ how: string }>(ARGS, env, run, true, true)
  assert.ok(Date.now() - started >= GO_ACK_MS - 50)
  assert.equal(r.json?.how, 'cold')
  assert.deepEqual(lines, ['msg:tech.engine', `cold run ${ARGS.join(' ')}`])
  assert.equal(alive(pids()[0]!.pid), false, 'двух движков с окнами Betsy одновременно не бывает')
})

test('отмена сразу после разрешения — итог «отменено»; отмена, пока запасной движок молчит, — обычный запуск не начинается', async () => {
  const a = runnerSetup('long')
  a.runner.standby(ARGS, a.env)
  await until(() => a.pids().length === 1)
  const run = a.runner.runJson<{ how: string }>(ARGS, a.env, a.run, true, true)
  assert.equal(a.runner.cancel(), true)
  const r = await run
  assert.equal(r.code, ENGINE_EXIT.cancelled)
  assert.equal(a.pids().length, 1)

  const b = runnerSetup('deaf')
  b.runner.standby(ARGS, b.env)
  await until(() => b.pids().length === 1)
  const second = b.runner.runJson<{ how: string }>(ARGS, b.env, b.run, true, true)
  await wait(50)
  assert.equal(b.runner.cancel(), true)
  const r2 = await second
  assert.equal(r2.code, ENGINE_EXIT.cancelled)
  assert.equal(b.pids().length, 1, 'обычный запуск после отмены не начинается')
})

test('второй запрос запасной движок не плодит; прогон без права на него его не трогает; не подходящий прогон — закрывает', async () => {
  const { runner, env, pids, run } = runnerSetup()
  runner.standby(ARGS, env)
  runner.standby(ARGS, env)
  await until(() => pids().length >= 1)
  await wait(100)
  assert.equal(pids().length, 1)
  // прогон не с окнами Betsy (чтение связей): запасной движок остаётся
  const scan = await runner.runJson<{ how: string }>(['--scan', 'c.xlsx'], env, run)
  assert.equal(scan.json?.how, 'cold')
  assert.equal(alive(pids()[0]!.pid), true)
  // печать без --apply (командная строка движка): запасной не подходит — закрыт
  const trial = await runner.runJson<{ how: string }>(ARGS.filter((a) => a !== '--apply'), env, run, true, true)
  assert.equal(trial.json?.how, 'cold')
  await until(() => !alive(pids()[0]!.pid))
})

// ── главный процесс: когда запасной движок запускается ────────────────────────

/** Контроль качества с директорией фиш, как в Windows; `runner` записывает, что у него просили. */
async function printingSync() {
  const { SyncService } = await import('../src/host/SyncService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'somasync-warm-'))
  const settings = parseSettings({ workplace: 'calitate', desks: { calitate: { target: 'local' } }, betsy: { dirs: { local: dir } }, signatures: { calitate: '/sig/calitate.png', atelier: '/sig/atelier.png', laborator: '/sig/laborator.png' } })
  const asked: string[] = []
  const launches: Array<{ args: string[]; env: Record<string, string>; spare: boolean }> = []
  const warmed: Array<{ args: string[]; env: Record<string, string> }> = []
  const runner = {
    standby: (args: string[], env: Record<string, string>) => void (asked.push('standby'), warmed.push({ args, env })),
    dropStandby: () => void asked.push('drop'),
    runJson: async (args: string[], env: Record<string, string>, _run: unknown, _cancellable: boolean, spare: boolean) => (asked.push('run'), launches.push({ args, env, spare }), { code: ENGINE_EXIT.ok, err: '', json: null }),
  }
  const journal = { event: () => undefined, beginRun: () => ({ id: 1 }), finishRun: () => undefined }
  const sync = new SyncService({ getSnapshot: () => settings } as never, journal as never, runner as never)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  return { sync, dir, asked, launches, warmed, restore: () => Object.defineProperty(process, 'platform', platform) }
}

test('вопрос о печати показан — движок запускается заранее с тем же, с чем пойдёт печать; печать может его взять', async () => {
  const { sync, dir, asked, launches, warmed, restore } = await printingSync()
  try {
    sync.warmPrint()
    await until(() => asked.length === 1)
    assert.deepEqual(asked, ['standby'])
    assert.deepEqual(await sync.writeBetsy(), { ok: true })
    assert.deepEqual(asked, ['standby', 'run'])
    assert.deepEqual(warmed[0], { args: launches[0]!.args, env: launches[0]!.env }, 'иначе печать запасной движок не узнает')
    assert.deepEqual(launches[0]!.args, ['--print', '--apply', dir])
    assert.deepEqual([launches[0]!.env.SIGNATURE, launches[0]!.env.SIGNATURE_ATELIER, launches[0]!.env.SIGNATURE_LAB], ['/sig/calitate.png', '/sig/atelier.png', '/sig/laborator.png'])
    assert.equal(launches[0]!.spare, true)
    // печать не подтверждена — запасной движок закрывается
    sync.dropWarm()
    assert.deepEqual(asked, ['standby', 'run', 'drop'])
  } finally {
    restore()
  }
})

test('запасной движок не запускается: идёт другой прогон; директория фиш недоступна; вопрос отклонён или печать началась раньше, чем он успел запуститься', async () => {
  const busy = await printingSync()
  try {
    busy.sync['patch']({ busy: 'plan' })
    busy.sync.warmPrint()
    await wait(50)
    assert.deepEqual(busy.asked, [], 'запасной движок читал бы Betsy одновременно с идущим прогоном')
  } finally {
    busy.restore()
  }

  // директория фиш недоступна (сетевой диск не подключён): подключает его подтверждённая печать, не вопрос
  const offline = await printingSync()
  try {
    fs.rmSync(offline.dir, { recursive: true })
    offline.sync.warmPrint()
    await wait(50)
    assert.deepEqual(offline.asked, [])
  } finally {
    offline.restore()
  }

  const refused = await printingSync()
  try {
    refused.sync.warmPrint()
    // отказ пришёл, пока проверялась директория фиш: движок уже не запускается
    refused.sync.dropWarm()
    await wait(50)
    assert.deepEqual(refused.asked, ['drop'])
  } finally {
    refused.restore()
  }

  const early = await printingSync()
  try {
    early.sync.warmPrint()
    const write = early.sync.writeBetsy()
    await write
    await wait(50)
    assert.deepEqual(early.asked, ['run'], 'печать уже началась обычным запуском: второй движок не нужен')
  } finally {
    early.restore()
  }
})

test('лаборатория и цех: «Запись» запасного движка не просит и не берёт', async () => {
  const { SyncService } = await import('../src/host/SyncService')
  const asked: string[] = []
  const runner = { standby: () => void asked.push('standby'), dropStandby: () => void asked.push('drop'), runJson: () => assert.fail('движок не запускается') }
  const journal = { event: () => undefined }
  for (const workplace of ['atelier', 'laborator'] as const) {
    const sync = new SyncService({ getSnapshot: () => ({ ...DEFAULT_SETTINGS, workplace }) } as never, journal as never, runner as never)
    sync.warmPrint()
    await wait(30)
  }
  assert.deepEqual(asked, [])
})
