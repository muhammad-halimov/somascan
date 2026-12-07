/**
 * Слежение контроля качества — режим просмотра Betsy («Старт» у «Качества»): в Betsy ничего не нажимается, только
 * смотрится, что выделено на доске (строка состояния «Pcs» и цвета ячеек, `engine/betsy/print/BetsyUi`), и в журнал
 * пишется, когда выделение меняется: сколько выделено и все ли зелёные — можно ли печатать «Записью».
 *
 * Связь с окнами Windows (`WinDriver`) поднимается в фоне — «Старт» её не ждёт (первый запуск драйвера — с компиляцией),
 * её ждёт первая проверка; держится всё слежение; не поднялась или оборвалась — заново при следующей проверке.
 * Мышь не трогается и Betsy вперёд не выводится: доска, закрытая другим окном, — так и пишется. Доска не листается:
 * выделенное за краем доски проверит «Запись» (там доска листается), слежение смотрит видимые.
 * У «Записи» высший приоритет: она начинается — идущая проверка прерывается (`interrupt`: драйвер закрывается вместе
 * с недоделанными вызовами, Betsy их больше не обслуживает), а новых до её конца не будет (`ConsumWatcher`).
 *
 * РИСК: этот код движка (`engine/betsy/print`) работает не в отдельном процессе движка, а в главном: дочерний процесс
 * Windows PowerShell (драйвер окон), именованный канал и UI Automation. Ожидание ответов асинхронное — зависший драйвер
 * держит только проверку слежения, но сбой драйвера или канала, не пойманный здесь, попадает в главный процесс
 * (окно и трей), а не в прогон движка.
 */
import { message, MessageError, type Message } from '@/shared/messages'
import type { DeskLog } from '@/engine/betsy/print/BetsyDesk'
import { BetsyUi } from '@/engine/betsy/print/BetsyUi'
import { WinDriver, WinDriverError } from '@/engine/betsy/print/windows/WinDriver'
import { canPrintBetsy } from '@/shared/settings'
import type { Journal } from './Journal'

/** Подробности работы с окнами слежению не нужны. */
const QUIET: DeskLog = { step: () => undefined, detail: () => undefined }

/** Сколько держать драйвер, поднятый заранее, если слежение его не взяло, мс. */
const WARM_IDLE_MS = 5 * 60_000

/** Через сколько проверок забывать найденные элементы (память драйвера). */
const FORGET_EVERY = 20

/** Слежение за выделением на доске Betsy. */
export class BetsyObserver {
  private readonly journal: Journal
  private ui: BetsyUi | null = null
  /** Связь с окнами поднимается (`connect`). */
  private opening: Promise<BetsyUi | null> | null = null
  /** Номер слежения: связь, поднятая для прошлого, закрывается. */
  private generation = 0
  /** Драйвер окон уже собирался за этот запуск программы (`prepare`). */
  private prepared = false
  /** Драйвер, поднятый заранее (`prepare`), — для первой связи слежения; `null` — взят или не поднимался. */
  private warm: Promise<WinDriver | null> | null = null
  /** Окно Betsy найдено при прошлой проверке (`null` — ещё не проверяли). */
  private found: boolean | null = null
  /** Строка состояния прошлой проверки: не изменилась — выделение то же, доска не читается. */
  private lastStatus: string | null = null
  /** Последнее событие выделения (не повторяется). */
  private lastEvent: string | null = null
  private ticks = 0
  /** Номер проверки: прерванная (`interrupt`) дальше Betsy не трогает и ничего не сообщает. */
  private round = 0
  /** Проверка обращается к Betsy через драйвер (связь поднята). */
  private polling = false

  constructor(journal: Journal) {
    this.journal = journal
  }

  /**
   * Поднимает драйвер окон заранее (первый запуск — импорт UI Automation и компиляция, до минуты) и держит его для
   * первой связи слежения (`connect`): «Старт» не ждёт второго PowerShell. Не понадобился за `WARM_IDLE_MS` —
   * закрывается. Один раз за запуск программы, только в Windows; не вышло — свой драйвер поднимет «Старт» или «Запись».
   */
  prepare(): void {
    if (this.prepared || !canPrintBetsy(process.platform)) return
    this.prepared = true
    const warm = WinDriver.start().catch(() => null)
    this.warm = warm
    setTimeout(() => {
      if (this.warm !== warm) return
      this.warm = null
      void warm.then((driver) => driver?.close())
    }, WARM_IDLE_MS).unref()
  }

  /** Драйвер для связи: поднятый заранее (`prepare`, один раз), иначе — новый. */
  private async driver(): Promise<WinDriver> {
    const warm = this.warm
    this.warm = null
    const ready = warm ? await warm : null
    return ready?.alive ? ready : WinDriver.start()
  }

  /** Начало слежения: связь с окнами поднимается в фоне. @returns Почему нельзя (не Windows) или `null`. */
  async start(): Promise<Message | null> {
    this.stop()
    if (!canPrintBetsy(process.platform)) return message('betsyPrint.windowsOnly')
    void this.connect()
    return null
  }

  /** Поднимает связь с окнами; не поднялась — причина в журнал. @returns Betsy на экране или `null`. */
  private connect(): Promise<BetsyUi | null> {
    const generation = this.generation
    const current = () => generation === this.generation
    const opening: Promise<BetsyUi | null> = this.driver()
      .then((driver) => new BetsyUi(driver, QUIET))
      .then(
        (ui) => {
          if (!current()) {
            ui.close()
            return null
          }
          this.ui = ui
          return ui
        },
        (e: unknown) => {
          if (current()) this.report('err', e instanceof MessageError ? e.msg : message('error.other', { error: (e as Error).message }))
          return null
        },
      )
      .finally(() => {
        if (this.opening === opening) this.opening = null
      })
    this.opening = opening
    return opening
  }

  /** Одна проверка: окно Betsy, выделение, событие в журнал, если изменилось. */
  async tick(): Promise<void> {
    const round = ++this.round
    const ui = this.ui ?? (await (this.opening ?? this.connect()))
    // прервана, пока поднималась связь: связь остаётся для следующих проверок
    if (!ui || round !== this.round) return
    this.polling = true
    try {
      if (++this.ticks % FORGET_EVERY === 0) await ui.forget()
      const betsy = await ui.attach()
      if (this.found !== true) this.journal.event('info', message('betsyPrint.watchFound', { title: betsy.title }))
      this.found = true
      const status = await ui.selection()
      if (!status) return this.report('warn', message('betsyPrint.noStatus'))
      if (status.text === this.lastStatus) return
      this.lastStatus = status.text
      if (status.pcs < 1) return this.report('info', message('betsyPrint.watchCleared'))
      const board = await ui.visibleBoard(status.pcs)
      const notGreen = board.selected.filter((c) => c.state !== 'green').length
      if (board.covered) return this.report('warn', message('betsyPrint.watchCovered', { pcs: status.pcs }))
      if (notGreen) return this.report('warn', message('betsyPrint.watchNotGreen', { pcs: status.pcs, bad: notGreen }))
      // видна часть выделенного: видимые зелёные, остальное — при «Записи»
      if (board.selected.length < status.pcs) return this.report('info', message('betsyPrint.watchPartly', { pcs: status.pcs, cells: board.selected.length }))
      if (board.selected.length !== status.pcs) return this.report('warn', message('betsyPrint.watchMismatch', { pcs: status.pcs, cells: board.selected.length }))
      this.report('ok', message('betsyPrint.watchGreen', { pcs: status.pcs }))
    } catch (e) {
      this.lastStatus = null
      // прервана «Записью» (драйвер закрыт): не ошибка, связь поднимется при следующей проверке
      if (round !== this.round) return
      if (e instanceof MessageError && e.msg.code === 'betsyPrint.notRunning') {
        // окна Betsy нет: один раз, пока не появится
        if (this.found !== false) this.journal.event('warn', e.msg)
        this.found = false
        this.lastEvent = null
        return
      }
      if (e instanceof MessageError) return this.report('warn', e.msg)
      if (e instanceof WinDriverError) {
        // связь с окнами оборвалась: причина — в журнал, заново при следующей проверке
        this.report('warn', message('error.other', { error: e.message }))
        const last = this.lastEvent
        this.stop()
        this.lastEvent = last
        return
      }
      // слежение не останавливается: причина — в журнал
      this.report('err', message('error.other', { error: (e as Error).message }))
    } finally {
      this.polling = false
    }
  }

  /**
   * Начинается «Запись»: идущая проверка прерывается. Обращается к Betsy — драйвер закрывается (недоделанные вызовы
   * UI Automation обрываются, Betsy отвечает только «Записи»); ждёт связи — связь доподнимется, но до Betsy проверка
   * не дойдёт. О чём уже сообщено — помнится: после «Записи» сообщается только новое.
   */
  interrupt(): void {
    this.round++
    if (!this.polling) return
    this.ui?.close()
    this.ui = null
  }

  /** Событие выделения — если отличается от прошлого. */
  private report(level: 'info' | 'ok' | 'warn' | 'err', msg: Message): void {
    const key = JSON.stringify(msg)
    if (key === this.lastEvent) return
    this.lastEvent = key
    this.journal.event(level, msg)
  }

  /** Забывает, о чём уже сообщал (журнал очищен): ближайшая проверка снова сообщит окно Betsy и выделение. */
  forgetReported(): void {
    this.found = null
    this.lastStatus = null
    this.lastEvent = null
  }

  /** Конец слежения: связь с окнами закрывается (поднимаемая — закроется, когда поднимется). */
  stop(): void {
    this.generation++
    // идущая проверка заканчивается молча
    this.round++
    this.ui?.close()
    this.ui = null
    this.opening = null
    this.forgetReported()
    this.ticks = 0
  }
}
