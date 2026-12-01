/**
 * Печать фиши из Betsy (контроль качества, «Запись»): выделенные на доске Betsy элементы → жёсткие проверки
 * (`SelectionChecks`) → шаблон по типу → Print label → DOCX в директорию рапортов → постобработка (`FisaDocx`:
 * один элемент, серии диапазоном, без DoP).
 *
 *   sync.mjs --calitate --print [--apply] <директория рапортов>
 *
 * Без `--apply` — демонстрационно: проверки и выбор шаблона, «Print label» не нажимается.
 * Фиша — «Betsy report 01.12.2026-14.05.33 3f9a1c.docx» (`fisaFileName`: начало записи и случайный номер). Betsy
 * сохраняет её под простым именем («Betsy report 3f9a1c.docx», как run.py — «Betsy report.docx»), программа
 * переименовывает: в диалог Save As не попадают точки и дефисы времени. Копия до постобработки — `backup/Betsy`. Сторож шагов (как в run.py): шаг дольше своего срока (`STEP_LIMITS`) — ошибка «Betsy завис на шаге»,
 * связь с окнами закрывается; в «Подробно» — сколько длился каждый шаг. Перед работой Betsy выводится вперёд:
 * меню и доску не должно закрывать другое окно.
 * На время записи мышь оператора заблокирована (клики программы проходят), курсор в начале и в конце — в середине
 * экрана. Отмена («Запись» нажата ещё раз или Esc оператора) — между шагами и в паузах Betsy (`CancelledError`):
 * окна печати закрываются, а нажатое «Save» доводится до конца — фиша обрабатывается.
 *
 * РИСК: пока идёт печать, программа водит мышью и нажимает клавиши — оператору нельзя трогать мышь и клавиатуру.
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { message, MessageError } from '@/shared/messages'
import { ENGINE_EXIT, type SummaryBetsyPrint } from '@/shared/protocol'
import { abortable, CancelledError, throwIfCancelled } from '../../Cancel'
import { Backups } from '../../FileGuard'
import type { RunReport } from '../../RunReport'
import { SafeSave } from '../../SyncWriter'
import type { BetsyDesk, DeskLog, PrintStep } from './BetsyDesk'
import { BetsyUi } from './BetsyUi'
import { fixFisa, seriesLabel, type SeriesWarning } from './FisaDocx'
import { checkBoard, checkSelection, FISA_TEMPLATES, type SelectionCheck } from './SelectionChecks'
import { WinDriverError } from './windows/WinDriver'

/** Параметры печати. */
export interface BetsyPrintOptions {
  /** Директория рапортов: туда ложится фиша. */
  dir: string
  /** Печатать (иначе — проверки и шаблон, без «Print label»). */
  apply: boolean
  backupDays: number
}

/** Сколько может длиться шаг печати, с (как сторож шагов run.py); запуск драйвера — с его сборкой в первый раз. */
const STEP_LIMITS: Record<PrintStep, number> = {
  driver: 150,
  attach: 30,
  selection: 30,
  board: 60,
  reinforcement: 90,
  production: 90,
  template: 60,
  printLabel: 120,
  previewFile: 40,
  exportDocx: 60,
  exportOptions: 60,
  saveAs: 60,
  confirmSave: 90,
  openQuestion: 90,
  checkFile: 40,
  closePreview: 40,
}
/** Как часто сторож смотрит на шаг, мс. */
const WATCH_MS = 500

/** Секунды с одним знаком: «12.3». */
const secondsSince = (t: number) => ((Date.now() - t) / 1000).toFixed(1)

/** Предупреждения о сериях фиши. */
const SERIES_WARNINGS: Record<SeriesWarning, 'betsyPrint.seriesDuplicates' | 'betsyPrint.seriesGaps' | 'betsyPrint.seriesOrder'> = {
  duplicates: 'betsyPrint.seriesDuplicates',
  gaps: 'betsyPrint.seriesGaps',
  order: 'betsyPrint.seriesOrder',
}

/**
 * Имя фиши: «Betsy report 01.12.2026-14.05.33 3f9a1c.docx» — местное время начала записи и случайный номер
 * (`id`): две записи в одну секунду не совпадут. Время — через точки: двоеточие в именах файлов Windows запрещено.
 */
export function fisaFileName(at: Date, id: string): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const date = `${two(at.getDate())}.${two(at.getMonth() + 1)}.${at.getFullYear()}`
  const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`
  return `Betsy report ${date}-${time} ${id}.docx`
}

/** Случайный номер фиши: 6 шестнадцатеричных знаков. */
const fisaId = () => randomBytes(3).toString('hex')

/** Печать фиши из Betsy. */
export class BetsyPrinter {
  private readonly options: BetsyPrintOptions
  private readonly report: RunReport
  private readonly stamp: string
  /** Отмена печати: из программы («Запись» ещё раз) или Esc оператора (`BetsyDesk.hold`). */
  private readonly stop = new AbortController()
  /** Betsy на экране (в проверках — подделка). */
  private readonly open: (log: DeskLog, signal?: AbortSignal) => Promise<BetsyDesk>
  private readonly log: DeskLog
  /** Начало записи (имя фиши). */
  private startedAt = new Date()
  /** Шаг, на котором печать сейчас (сторож, ошибка связи с окнами), и когда он начался. */
  private current: PrintStep = 'driver'
  private stepStarted = Date.now()

  constructor(options: BetsyPrintOptions, report: RunReport, stamp: string, signal?: AbortSignal, open: (log: DeskLog, signal?: AbortSignal) => Promise<BetsyDesk> = (log, s) => BetsyUi.open(log, s)) {
    this.options = options
    this.report = report
    this.stamp = stamp
    if (signal?.aborted) this.stop.abort()
    else signal?.addEventListener('abort', () => this.stop.abort(), { once: true })
    this.open = open
    let first = true
    this.log = {
      step: (step) => {
        // сколько длился прошлый шаг — в «Подробно», как в run.py
        if (!first) report.line(`   (${secondsSince(this.stepStarted)} с)`)
        first = false
        this.current = step
        this.stepStarted = Date.now()
        report.say('tech.printStep', { step: message(`betsyPrint.step.${step}`) })
      },
      detail: (text) => report.line(`   ${text}`),
    }
  }

  /**
   * Следующий шаг печати — в журнал.
   * @throws {CancelledError} Отмена запрошена: дальше не идти.
   */
  private step(step: PrintStep): void {
    throwIfCancelled(this.stop.signal)
    this.log.step(step)
  }

  /** Esc оператора во время записи: отмена (один раз). */
  private escape(): void {
    if (this.stop.signal.aborted) return
    this.report.say('tech.printEscape', undefined, 'warn')
    this.stop.abort()
  }

  /**
   * Запись: драйвер, мышь оператора — заблокирована (Esc — отмена), курсор — в середину экрана, затем шаги
   * печати (`cycle`); в конце — меню закрыты, курсор в середине, мышь отпущена.
   * @returns Код выхода. @throws {CancelledError} Печать отменена.
   */
  async run(): Promise<number> {
    const { report, log } = this
    const { signal } = this.stop
    this.startedAt = new Date()
    const started = this.startedAt.getTime()
    const held: { desk: BetsyDesk | null; opening: Promise<BetsyDesk> | null } = { desk: null, opening: null }
    let watch: ReturnType<typeof setInterval> | undefined
    // сторож шагов: шаг дольше своего срока — Betsy завис; драйвер закрывается ниже (его вызовы завершатся ошибкой)
    const hung = new Promise<never>((_, reject) => {
      watch = setInterval(() => {
        const limit = STEP_LIMITS[this.current]
        if (Date.now() - this.stepStarted > limit * 1000) reject(new MessageError(message('betsyPrint.timeout', { step: message(`betsyPrint.step.${this.current}`), seconds: limit })))
      }, WATCH_MS)
    })
    const work = (async () => {
      this.step('driver')
      const begun = Date.now()
      held.opening = this.open(log, signal)
      // запуск драйвера (первый — со сборкой) не ждёт до конца, если печать отменили
      const desk = await abortable(held.opening, signal, (late) => late.close())
      held.desk = desk
      report.say('tech.printDriver', { seconds: secondsSince(begun) })
      await desk.hold(() => this.escape())
      await desk.centerCursor()
      return this.cycle(desk)
    })()
    work.catch(() => undefined)
    try {
      return await Promise.race([work, hung])
    } catch (e) {
      // отменили, пока драйвер не отвечал: не ошибка связи
      if (signal.aborted) throw new CancelledError()
      if (e instanceof WinDriverError) throw new MessageError(message('betsyPrint.driverLost', { step: message(`betsyPrint.step.${this.current}`), error: e.message }))
      throw e
    } finally {
      clearInterval(watch)
      const { desk } = held
      if (desk) {
        await desk.closePopups().catch(() => undefined)
        await desk.centerCursor().catch(() => undefined)
        await desk.release().catch(() => undefined)
        desk.close()
      } else if (!signal.aborted) {
        // драйвер ещё запускается (сторож): закрыть, когда запустится, — иначе движок не завершится; при отмене
        // закрывает `abortable`
        held.opening?.then((late) => late.close(), () => undefined)
      }
      report.line(`   (${secondsSince(this.stepStarted)} с) · всего ${secondsSince(started)} с`)
    }
  }

  /**
   * Проверки — в журнал, что выделено — в итог.
   * @returns Итог печати (фиша — после печати).
   * @throws {MessageError} Не пройдена хоть одна: печати нет.
   */
  private checked(checks: readonly SelectionCheck[], selected: Omit<SummaryBetsyPrint, 'file' | 'failed' | 'passed'>): SummaryBetsyPrint {
    const { report } = this
    for (const check of checks) report.say('tech.printCheck', { mark: check.ok ? 'OK' : 'XX', check: check.msg }, check.ok ? 'info' : 'err')
    const failed = checks.filter((c) => !c.ok).map((c) => c.msg)
    const print: SummaryBetsyPrint = { ...selected, file: null, failed, passed: checks.length - failed.length }
    report.summary.print = print
    if (failed.length) throw new MessageError(message('betsyPrint.checksFailed', { n: failed.length }))
    return print
  }

  /** Одна печать: проверки, шаблон, DOCX, постобработка. */
  private async cycle(desk: BetsyDesk): Promise<number> {
    const { report, options } = this
    const summary = report.summary
    this.step('attach')
    const betsy = await desk.attach()
    report.say('tech.printBetsy', { title: betsy.title, pid: betsy.pid })
    await desk.preflight()
    // Betsy — вперёд поверх всех окон: другое окно не должно закрывать меню и доску (клики — по экрану)
    await desk.focus()

    this.step('selection')
    const selection = await desk.selection()
    if (!selection) throw new MessageError(message('betsyPrint.noStatus'))
    if (selection.pcs < 1) throw new MessageError(message('betsyPrint.noSelection'))
    report.say('tech.printSelected', { pcs: selection.pcs })

    // жёсткие проверки: доска — сразу (не зелёные, перекрытые — отчёты Betsy не открываются), затем оба отчёта
    this.step('board')
    const board = await desk.board(true)
    const boardChecks = checkBoard(selection.pcs, board)
    if (boardChecks.some((c) => !c.ok)) this.checked(boardChecks, { element: '', serie: '', kind: null, pcs: selection.pcs, template: '' })
    this.step('reinforcement')
    const reinforcement = await desk.report('reinforcement')
    this.step('production')
    const production = await desk.report('production')
    const verdict = checkSelection({ pcs: selection.pcs, board, reinforcement, production })
    const template = FISA_TEMPLATES[verdict.kind]
    const serie = verdict.series.length ? seriesLabel(verdict.series).text : ''
    const print = this.checked(verdict.checks, { element: verdict.element, serie, kind: verdict.kind, pcs: selection.pcs, template })
    report.say('tech.printKind', { kind: verdict.kind === 'prec' ? 'Prec' : 'Armat', element: verdict.element, serie, template }, 'ok')

    this.step('template')
    await desk.setTemplate(template)
    if (!options.apply) {
      report.line()
      report.say('tech.printDry')
      return ENGINE_EXIT.ok
    }

    fs.mkdirSync(options.dir, { recursive: true })
    const id = fisaId()
    const printed = path.join(options.dir, `Betsy report ${id}.docx`)
    if (!(await desk.printDocx(template, printed))) throw new MessageError(message('betsyPrint.fileNotCreated', { file: printed }))
    const file = path.join(options.dir, fisaFileName(this.startedAt, id))
    fs.renameSync(printed, file)
    print.file = path.basename(file)
    summary.wrote = true
    await this.finish(file, { pcs: selection.pcs, item: verdict.element, series: verdict.series })
    report.say('tech.printSaved', { file }, 'ok')
    return ENGINE_EXIT.ok
  }

  /**
   * Постобработка фиши: сверка с выделенным, один элемент, серии диапазоном, без DoP; копия — до правки.
   * @throws {MessageError} Не совпало с выделенным или строение не узнано — фиша остаётся как напечатана.
   */
  private async finish(file: string, expect: { pcs: number; item: string; series: number[] }): Promise<void> {
    const { report } = this
    const fixed = await fixFisa(fs.readFileSync(file), expect)
    report.say('tech.printDocx', { pages: fixed.pages, elements: fixed.elements, series: fixed.series.join(', ') || '—' })
    for (const w of fixed.warnings) report.warning(message(SERIES_WARNINGS[w], { series: fixed.series.join(', '), serie: fixed.serie }))
    if (!fixed.bytes) {
      report.say('tech.printDocxAlready', { serie: fixed.serie })
      return
    }
    if (!fixed.dopRemoved) report.warning(message('betsyPrint.noDop'))
    new Backups(this.options.backupDays).save([{ file, kind: 'betsy' }], this.stamp)
    report.summary.backup = this.stamp
    await SafeSave.bytes(file, fixed.bytes, async (tmp) => fixFisa(fs.readFileSync(tmp), null))
    report.say('tech.printDocxFixed', { serie: fixed.serie })
  }
}
