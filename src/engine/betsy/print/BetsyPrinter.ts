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
 * переименовывает: в диалог Save As не попадают точки и дефисы времени. Копия до постобработки — `backup/Betsy`.
 * Подписи (`FisaSignature`) — вместе с постобработкой: контролёра (подпись «Качества») — в строки «Inginer controlul
 * calitatii», цеха (подпись «Цеха») — в строки «Sef atelier carcase armatura»; не выбрана — эти строки без подписи
 * (предупреждение).
 *
 * Сторож шагов (как в run.py): шаг дольше своего срока (`BetsySpec.STEP_LIMITS`) — ошибка «Betsy завис на шаге», связь
 * с окнами закрывается; в «Подробно» — сколько длился каждый шаг. Перед работой Betsy выводится вперёд: меню
 * и доску не должно закрывать другое окно.
 * На время записи мышь оператора заблокирована (клики программы проходят), курсор в начале и в конце — в середине
 * экрана. Отмена («Запись» нажата ещё раз или Esc оператора) — между шагами и в паузах Betsy (`CancelledError`):
 * окна печати закрываются, а нажатое «Save» доводится до конца — фиша обрабатывается.
 *
 * РИСК: пока идёт печать, программа водит мышью и нажимает клавиши — оператору нельзя трогать мышь и клавиатуру.
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { message, MessageError, type Message } from '@/shared/messages'
import { ENGINE_EXIT, FISA_KIND_NAMES, SIGNERS, type FisaSigner, type SummaryBetsyPrint } from '@/shared/protocol'
import { abortable, CancelledError, throwIfCancelled } from '../../Cancel'
import { Backups } from '../../FileGuard'
import type { RunReport } from '../../RunReport'
import { SafeSave } from '../../SafeSave'
import { DeskLostError, stepName, type BetsyDesk, type DeskLog, type PrintStep } from './BetsyDesk'
import { FISA_TEMPLATES, STEP_LIMITS, WATCH_MS } from './BetsySpec'
import { BetsyUi } from './BetsyUi'
import { readSignature, type SignatureImage } from '../FrameDocument'
import { fixFisa, seriesLabel, type SeriesWarning } from './FisaDocx'
import { FISA_SIGNERS, signedRows, signFisa, type SignedFisa } from './FisaSignature'
import { checkBoard, checkSelection, type FisaKind, type SelectionCheck } from './SelectionChecks'

/** Параметры печати. */
export interface BetsyPrintOptions {
  /** Директория рапортов: туда ложится фиша. */
  dir: string
  /** Печатать (иначе — проверки и шаблон, без «Print label»). */
  apply: boolean
  backupDays: number
  /** Подписи (PNG в папке данных программы) или пусто: контролёра (рабочее место «Качество») и цеха («Цех»). */
  signatures: Record<FisaSigner, string>
}

/** Кто подписал фишу (у кого подпись была выбрана), по порядку `SIGNERS`. */
const signers = (signed: SignedFisa) => SIGNERS.filter((s) => signed.rows[s])

/** Секунды с одним знаком: «12.3». */
const secondsSince = (t: number) => ((Date.now() - t) / 1000).toFixed(1)

/** Предупреждения о сериях фиши. */
const SERIES_WARNINGS: Record<SeriesWarning, 'betsyPrint.seriesDuplicates' | 'betsyPrint.seriesGaps' | 'betsyPrint.seriesOrder'> = {
  duplicates: 'betsyPrint.seriesDuplicates',
  gaps: 'betsyPrint.seriesGaps',
  order: 'betsyPrint.seriesOrder',
}

/** Что выделено — в итог печати (фиша и подписи — после печати). */
type PrintSelected = Omit<SummaryBetsyPrint, 'file' | 'failed' | 'passed' | 'signed'>

/** Не пройдены проверки доски — отчёты Betsy не читались: ни изделия, ни серий, ни типа, ни шаблона. */
const boardOnly = (pcs: number): PrintSelected => ({ element: '', serie: '', kind: null, pcs, template: '' })

/**
 * Печать только после пройденных проверок.
 * @param failed Не пройденные проверки (`recordChecks`).
 * @throws {MessageError} Не пройдена хоть одна: печати нет.
 */
function requirePassed(failed: readonly Message[]): void {
  if (failed.length) throw new MessageError(message('betsyPrint.checksFailed', { n: failed.length }))
}

/** Начало имени фиши: и то, под которым её сохраняет Betsy, и итоговое (с датой). */
const FISA_NAME = 'Betsy report'

/**
 * Имя фиши: «Betsy report 01.12.2026-14.05.33 3f9a1c.docx» — местное время начала записи и случайный номер
 * (`id`): две записи в одну секунду не совпадут. Время — через точки: двоеточие в именах файлов Windows запрещено.
 */
export function fisaFileName(at: Date, id: string): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const date = `${two(at.getDate())}.${two(at.getMonth() + 1)}.${at.getFullYear()}`
  const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`
  return `${FISA_NAME} ${date}-${time} ${id}.docx`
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
        report.say('tech.printStep', { step: stepName(step) })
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
        if (Date.now() - this.stepStarted > limit * 1000) reject(new MessageError(message('betsyPrint.timeout', { step: stepName(this.current), seconds: limit })))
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
      if (e instanceof DeskLostError) throw new MessageError(message('betsyPrint.driverLost', { step: stepName(this.current), error: e.message }))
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
   * Проверки — в журнал; их итог и что выделено — в итог печати (`summary.print`; фиша и подписи — после печати).
   * @returns Не пройденные проверки.
   */
  private recordChecks(checks: readonly SelectionCheck[], selected: PrintSelected): Message[] {
    const { report } = this
    for (const check of checks) report.say('tech.printCheck', { mark: check.ok ? 'OK' : 'XX', check: check.msg }, check.ok ? 'info' : 'err')
    const failed = checks.filter((c) => !c.ok).map((c) => c.msg)
    report.summary.print = { ...selected, file: null, failed, passed: checks.length - failed.length, signed: null }
    return failed
  }

  /** Итог печати дополняется: фиша записана, подписи поставлены. */
  private updatePrint(patch: Partial<Pick<SummaryBetsyPrint, 'file' | 'signed'>>): void {
    const { summary } = this.report
    if (summary.print) summary.print = { ...summary.print, ...patch }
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
    const board = await desk.boardForPrint(selection.pcs)
    const boardChecks = checkBoard(selection.pcs, board)
    if (boardChecks.some((c) => !c.ok)) requirePassed(this.recordChecks(boardChecks, boardOnly(selection.pcs)))
    this.step('reinforcement')
    const reinforcement = await desk.report('reinforcement')
    this.step('production')
    const production = await desk.report('production')
    const verdict = checkSelection({ pcs: selection.pcs, board, reinforcement, production })
    const template = FISA_TEMPLATES[verdict.kind]
    const serie = verdict.series.length ? seriesLabel(verdict.series).text : ''
    requirePassed(this.recordChecks(verdict.checks, { element: verdict.element, serie, kind: verdict.kind, pcs: selection.pcs, template }))
    report.say('tech.printKind', { kind: FISA_KIND_NAMES[verdict.kind], element: verdict.element, serie, template }, 'ok')

    this.step('template')
    await desk.setTemplate(template)
    if (!options.apply) {
      report.line()
      report.say('tech.printDry')
      return ENGINE_EXIT.ok
    }

    fs.mkdirSync(options.dir, { recursive: true })
    const id = fisaId()
    const printed = path.join(options.dir, `${FISA_NAME} ${id}.docx`)
    if (!(await desk.printDocx(template, printed))) throw new MessageError(message('betsyPrint.fileNotCreated', { file: printed }))
    const file = path.join(options.dir, fisaFileName(this.startedAt, id))
    fs.renameSync(printed, file)
    this.updatePrint({ file: path.basename(file) })
    summary.wrote = true
    await this.finish(file, verdict.kind, { pcs: selection.pcs, item: verdict.element, series: verdict.series })
    report.say('tech.printSaved', { file }, 'ok')
    return ENGINE_EXIT.ok
  }

  /**
   * Постобработка фиши: сверка с выделенным, один элемент, серии диапазоном, без DoP; подписи контролёра и цеха.
   * Копия — до правки, запись — с проверкой (фиша узнаётся, подписи на месте).
   * @throws {MessageError} Не совпало с выделенным или строение не узнано — фиша остаётся как напечатана.
   */
  private async finish(file: string, kind: FisaKind, expect: { pcs: number; item: string; series: number[] }): Promise<void> {
    const { report } = this
    const printed = new Uint8Array(fs.readFileSync(file))
    const fixed = await fixFisa(printed, expect)
    report.say('tech.printDocx', { pages: fixed.pages, elements: fixed.elements, series: fixed.series.join(', ') || '—' })
    for (const w of fixed.warnings) report.warning(message(SERIES_WARNINGS[w], { series: fixed.series.join(', '), serie: fixed.serie }))
    if (!fixed.bytes) report.say('tech.printDocxAlready', { serie: fixed.serie })
    else if (!fixed.dopRemoved) report.warning(message('betsyPrint.noDop'))
    const signed = await this.sign(fixed.bytes ?? printed)
    const bytes = signed?.bytes ?? fixed.bytes
    if (!bytes) return
    new Backups(this.options.backupDays).save([{ file, kind: 'betsy' }], this.stamp)
    report.summary.backup = this.stamp
    await SafeSave.bytes(file, bytes, async (tmp) => {
      const saved = new Uint8Array(fs.readFileSync(tmp))
      await fixFisa(saved, null)
      if (!signed) return
      const now = await signedRows(saved)
      if (signers(signed).some((s) => now[s].join() !== signed.rows[s]!.join())) throw new MessageError(message('betsyPrint.signVerify'))
    })
    if (fixed.bytes) report.say('tech.printDocxFixed', { serie: fixed.serie })
    if (!signed) return
    this.updatePrint({ signed: signed.rows })
    for (const signer of signers(signed)) {
      const rows = signed.rows[signer]!
      const expected = FISA_SIGNERS[signer].rows[kind]
      const who = message(`betsyPrint.signer.${signer}`)
      report.say('tech.printSigned', { who, rows: rows.join(', ') || '—' }, 'ok')
      if (rows.join() !== expected.join()) report.warning(message('betsyPrint.signRows', { who, rows: rows.join(', ') || '—', expected: expected.join(', ') }))
    }
  }

  /**
   * Подписи в фишу: контролёра и цеха — у кого выбрана. Не выбрана или файл не читается — его строки без подписи,
   * колонки «Semnatura» нет — фиша без подписей (предупреждения).
   * @returns Подписанная фиша или `null` — подписей нет.
   */
  private async sign(bytes: Uint8Array): Promise<SignedFisa | null> {
    const images: Partial<Record<FisaSigner, SignatureImage>> = {}
    for (const signer of SIGNERS) {
      const image = this.signatureImage(signer)
      if (image) images[signer] = image
    }
    if (!Object.keys(images).length) return null
    try {
      return await signFisa(bytes, images)
    } catch (e) {
      if (!(e instanceof MessageError)) throw e
      this.report.warning(e.msg)
      return null
    }
  }

  /**
   * Подпись из настроек: не выбрана или не PNG — `null` с предупреждением (где её выбрать: контролёра —
   * в «Расширенных» качества, цеха — в «Расширенных» цеха).
   */
  private signatureImage(signer: FisaSigner): SignatureImage | null {
    const file = this.options.signatures[signer]
    const params = { who: message(`betsyPrint.signer.${signer}`), where: message(`betsyPrint.signerWhere.${signer}`) }
    if (!file) {
      this.report.warning(message('betsyPrint.noSignature', params))
      return null
    }
    const image = readSignature(file)
    if (!image) this.report.warning(message('betsyPrint.signatureMissing', params))
    return image
  }

}
