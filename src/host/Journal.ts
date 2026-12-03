/**
 * Журнал программы: события (слежение, файлы, ошибки) и прогоны движка с итогом и техническим выводом.
 *
 * В памяти — последние записи для окна и трея; на диске — `log.txt` (на языке интерфейса, построчно, для разбора
 * проблем). Окно получает запись целиком при появлении и при завершении прогона (`subscribe`) и переводит её само:
 * события и строки движка хранятся кодами сообщений.
 */
import fs from 'node:fs'
import { formatIn, message, runHeadline, type Message } from '@/shared/messages'
import type { Language } from '@/shared/settings'
import { MAX_JOURNAL_ENTRIES, type JournalEntry, type JournalEvent, type JournalLevel, type JournalRun, type RunOutcome, type RunSummary, type RunTrigger, type TechLine } from '@/shared/protocol'

/** Сколько строк технического вывода держать у прогона. */
const MAX_RUN_LINES = 4000
/** Размер файла журнала, после которого он обрезается при запуске. */
const MAX_FILE_BYTES = 5e6
/** Сколько оставить от файла при обрезке. */
const KEEP_FILE_CHARS = 1e6

/** Журнал. */
export class Journal {
  /** Последние записи. */
  readonly entries: JournalEntry[] = []
  /** Файл журнала. */
  private readonly file: string
  private readonly listeners = new Set<(entry: JournalEntry) => void>()
  private nextId = 1
  /** Язык `log.txt` — язык интерфейса (задаётся, когда настройки прочитаны). */
  language: () => Language = () => 'en'

  constructor(file: string) {
    this.file = file
  }

  /** Текст сообщения для `log.txt`. */
  private text(m: Message): string {
    return formatIn(this.language(), m)
  }

  /**
   * Уровень строки технического вывода движка (stdout) без кода: сообщения движок пишет кодом (`TECH_MARK`),
   * как есть — только данные (метки копий, время шагов) и подробности работы с окнами Betsy, где предупреждение
   * начинается с «!», а ошибка драйвера окон может прийти текстом Windows.
   */
  static classify(line: string): TechLine['level'] {
    if (/Error/i.test(line)) return 'err'
    if (/^\s*!/.test(line)) return 'warn'
    return 'info'
  }

  /** Уровень строки stderr движка: предупреждения (`!`) — внимание, остальное — ошибка. */
  static classifyStderr(line: string): TechLine['level'] {
    return /^\s*!/.test(line) ? 'warn' : 'err'
  }

  /** Обрезает разросшийся файл журнала. */
  trimFile(): void {
    try {
      if (fs.statSync(this.file).size > MAX_FILE_BYTES) fs.writeFileSync(this.file, fs.readFileSync(this.file, 'utf8').slice(-KEEP_FILE_CHARS))
    } catch {
      // файла ещё нет
    }
  }

  /** Событие программы. */
  event(level: JournalLevel, msg: Message): void {
    const entry: JournalEvent = { kind: 'event', id: this.nextId++, t: Date.now(), level, msg }
    this.write(level, this.text(msg))
    this.push(entry)
  }

  /** Начало прогона. */
  beginRun(trigger: RunTrigger, file: string | null, apply: boolean): JournalRun {
    const run: JournalRun = { kind: 'run', id: this.nextId++, t: Date.now(), trigger, file, apply, outcome: 'running', finishedAt: null, summary: null, lines: [] }
    this.write('head', `── ${this.text(runHeadline(run))}${file ? ` · ${file}` : ''} · ${this.text(message(apply ? 'tech.applyOn' : 'tech.applyOff'))}`)
    this.push(run)
    return run
  }

  /** Строка технического вывода прогона без перевода (в окно уходит вместе с итогом). */
  runLine(run: JournalRun, level: TechLine['level'], text: string): void {
    if (run.lines.length < MAX_RUN_LINES) run.lines.push({ level, text })
    this.write(level, text)
  }

  /** Строка-сообщение движка: в окне переводится на язык интерфейса, в `log.txt` — на текущем языке. */
  runMessage(run: JournalRun, level: TechLine['level'], msg: Message): void {
    if (run.lines.length < MAX_RUN_LINES) run.lines.push({ level, msg })
    this.write(level, this.text(msg))
  }

  /** Конец прогона. */
  finishRun(run: JournalRun, outcome: RunOutcome, summary: RunSummary | null): void {
    run.outcome = outcome
    run.summary = summary
    run.finishedAt = Date.now()
    this.write(outcome === 'failed' ? 'err' : outcome === 'deferred' || outcome === 'cancelled' ? 'warn' : 'ok', this.text(runHeadline(run)) + (summary?.error ? `: ${this.text(summary.error)}` : ''))
    this.notify(run)
  }

  /** Очищает записи в памяти (файл остаётся). */
  clear(): void {
    this.entries.length = 0
  }

  /** Подписка на новые и изменённые записи. @returns Отписка. */
  subscribe(listener: (entry: JournalEntry) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private push(entry: JournalEntry): void {
    this.entries.push(entry)
    if (this.entries.length > MAX_JOURNAL_ENTRIES) this.entries.splice(0, this.entries.length - MAX_JOURNAL_ENTRIES)
    this.notify(entry)
  }

  private notify(entry: JournalEntry): void {
    for (const l of this.listeners) l(entry)
  }

  /** Строка в `log.txt`. */
  private write(level: string, text: string): void {
    try {
      fs.appendFileSync(this.file, `${new Date().toISOString()} [${level}] ${text}\n`)
    } catch {
      // журнал на диске — не главное
    }
  }
}
