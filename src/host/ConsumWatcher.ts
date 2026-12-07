/**
 * Слежение рабочего места: раз в `intervalSec` секунд — проверка.
 *
 *   цех       — каждый Consum (время изменения и размер): изменился — прогон синхронизации по нему;
 *   качество  — режим просмотра Betsy (`betsy`, см. `BetsyObserver`): выделение на доске — в журнал, в Betsy
 *               ничего не нажимается; за таблицей лаборатории слежения нет — её читает «Запись».
 *
 * Consum изменился — пауза `settleSec` (редактор дописывает файл), затем прогон.
 * Идёт прогон или ждёт своей очереди «Запись» (`SyncService.turn`) — слежение уступает: проверка ничего не начинает
 * (изменения увидит следующая), идущая проверка Betsy прерывается (`yieldToWrite`).
 * Отложенная запись (`pending`: файл был открыт в редакторе) повторяется, когда замки редакторов исчезнут.
 * «Слежение включено» хранится в настройках (`running`): после перезапуска программа продолжает с того же места.
 *
 * Consum в Google Drive: перед каждой проверкой изменившийся на Drive Consum скачивается в локальную копию
 * (`remote.refreshConsums`), и проверка видит изменение копии.
 *
 * В конце каждой проверки — мост с телефонами (`bridge`, см. `PhoneBridge`): в том же цикле, чтобы его прогон
 * не совпал с прогоном по Consum.
 *
 * Файлы проверяются асинхронно (`./files`): медленный сетевой диск не останавливает программу.
 * Рабочее место во время слежения не меняется (вкладки на «Главной» недоступны): слежение — за его таблицами.
 *
 * РИСК: на медленном сетевом диске `settleSec` может не хватить — движок прочтёт недописанный Consum.
 * Прогон запускают только изменения Consum: правки Sarjele или Probe сами прогон не запускают.
 */
import path from 'node:path'
import { message, type Message } from '@/shared/messages'
import type { ActionResult, RunTrigger } from '@/shared/protocol'
import { isAtelier, MIN_INTERVAL_SEC, usesBetsy } from '@/shared/settings'
import { fileStamp, openInEditor } from './files'
import type { Journal } from './Journal'
import type { SettingsStore } from './SettingsStore'
import type { SyncService } from './SyncService'

/** Слежение за Consum в удалённом хранилище (Google Drive). */
export interface RemoteConsums {
  active(): boolean
  /** Скачивает Consum, изменившиеся на удалённом хранилище. */
  refreshConsums(): Promise<void>
}

/** Мост с телефонами: своя проверка в цикле слежения. */
export interface BridgeTick {
  tick(): Promise<void>
}

/** Просмотр Betsy (контроль качества): начало, проверка, конец. */
export interface BetsyWatch {
  /** @returns Почему следить нельзя или `null`. */
  start(): Promise<Message | null>
  tick(): Promise<void>
  /** Забывает, о чём уже сообщал (журнал очищен): ближайшая проверка снова сообщит окно Betsy и выделение. */
  forgetReported(): void
  /** Начинается «Запись»: идущая проверка бросает Betsy, не дожидаясь ответов. */
  interrupt(): void
  stop(): void
}

/** Службы, с которыми работает слежение (задаёт `HostServices`). */
export interface WatchLinks {
  /** Consum в удалённом хранилище. */
  remote?: RemoteConsums | null
  /** Мост с телефонами. */
  bridge?: BridgeTick | null
  /** Просмотр Betsy у контроля качества. */
  betsy?: BetsyWatch | null
}

/** Пауза. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Слежение за Consum. */
export class ConsumWatcher {
  private readonly settings: SettingsStore
  private readonly journal: Journal
  private readonly sync: SyncService
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Слежение идёт. */
  private watching = false
  /** Последний снимок: файл → «время:размер». */
  private lastSnap: Record<string, string | null> = {}
  /** Consum в удалённом хранилище. */
  private readonly remote: RemoteConsums | null
  /** Мост с телефонами. */
  private readonly bridge: BridgeTick | null
  /** Просмотр Betsy у контроля качества. */
  private readonly betsy: BetsyWatch | null
  /** Идёт проверка. */
  private ticking = false
  /** Просили проверить сейчас, пока шла проверка: следующая — сразу после неё. */
  private wakeRequested = false
  /**
   * Прогон при ближайшей проверке, не дожидаясь изменения таблиц: первый — после «Старта», «слежение продолжается» —
   * после очистки журнала (`journalCleared`); `null` — нет.
   */
  private pending: RunTrigger | null = null

  constructor(settings: SettingsStore, journal: Journal, sync: SyncService, links: WatchLinks = {}) {
    this.settings = settings
    this.journal = journal
    this.sync = sync
    this.remote = links.remote ?? null
    this.bridge = links.bridge ?? null
    this.betsy = links.betsy ?? null
  }

  /** Идёт ли слежение. */
  get active(): boolean {
    return this.watching
  }

  /** Запоминает текущее состояние файлов (после отката, чтобы он не считался изменением). */
  async resnapshot(): Promise<void> {
    this.lastSnap = await this.snapAll()
  }

  /** Цех (Consum → Sarjele и Probe): Google Drive, отложенная запись и мост с телефонами — только у него. */
  private get atelier(): boolean {
    return isAtelier(this.settings.getSnapshot().workplace)
  }

  /** Контроль качества: вместо слежения за таблицами — просмотр Betsy. */
  private get betsyView(): boolean {
    return usesBetsy(this.settings.getSnapshot().workplace)
  }

  /** Идёт прогон или «Запись» ждёт очереди: слежение ничего не начинает. */
  private get occupied(): boolean {
    const { busy, queued } = this.sync.getSnapshot()
    return !!busy || !!queued
  }

  /**
   * Включает слежение. «Старт» не ждёт первой проверки (прогон у цеха, окно Betsy и выделение у качества):
   * она идёт сразу следом, журнал заполняется по ходу.
   */
  async start(): Promise<ActionResult> {
    if (this.watching) return { ok: true }
    const bad = !this.betsyView ? await this.sync.readyToRead() : this.betsy ? await this.betsy.start() : message('event.noRun')
    if (bad) {
      this.journal.event('err', bad)
      this.settings.update({ running: false })
      return { ok: false, error: bad }
    }
    this.watching = true
    this.settings.update({ running: true })
    this.sync.setWatch({ status: 'watching', nextCheckAt: null })
    this.announce('event.watchStarted')
    this.lastSnap = await this.snapAll()
    if (!this.betsyView) this.pending = 'first'
    this.wake()
    return { ok: true }
  }

  /**
   * Журнал очищен: идёт слежение — оно продолжается, и журнал не остаётся пустым до следующего изменения. Событие
   * «слежение продолжается», а ближайшая проверка, не дожидаясь таймера, снова показывает текущее состояние, как
   * при «Старте»: у цеха — прогон, у качества — окно Betsy и выделение.
   */
  journalCleared(): void {
    if (!this.watching) return
    this.announce('event.watchResumed')
    if (this.betsyView) this.betsy?.forgetReported()
    else this.pending ??= 'resume'
    this.wake()
  }

  /** Событие о слежении (запущено, продолжается): что делает и как часто проверяет. */
  private announce(code: 'event.watchStarted' | 'event.watchResumed'): void {
    const s = this.settings.getSnapshot()
    const mode = this.betsyView ? 'betsy' : s.write ? 'write' : 'dry'
    this.journal.event('info', message(code, { mode: message(`event.watchMode.${mode}`), seconds: s.intervalSec }))
  }

  /**
   * «Запись» начинается или встала в очередь (`SyncService`): у неё высший приоритет — идущая проверка Betsy
   * прерывается, Betsy отвечает только «Записи». Прогоны слежения и так не начнутся, пока она не закончится.
   */
  yieldToWrite(): void {
    if (this.ticking) this.betsy?.interrupt()
  }

  /**
   * Проверка сейчас, не дожидаясь таймера («звонок» телефона через Firestore). Идёт проверка — следующая сразу
   * после неё.
   */
  wake(): void {
    if (!this.watching) return
    if (this.ticking) {
      this.wakeRequested = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.tick(), 0)
  }

  /** Планирует следующую проверку. */
  scheduleNext(): void {
    if (this.timer) clearTimeout(this.timer)
    if (!this.watching) return
    const ms = this.wakeRequested ? 0 : Math.max(MIN_INTERVAL_SEC, this.settings.getSnapshot().intervalSec) * 1000
    this.wakeRequested = false
    this.sync.setWatch({ nextCheckAt: Date.now() + ms })
    this.timer = setTimeout(() => void this.tick(), ms)
  }

  /** Выключает слежение. `persist: false` — при выходе из программы (воля «включено» сохраняется). */
  stop({ persist = true }: { persist?: boolean } = {}): void {
    if (persist) this.settings.update({ running: false })
    if (!this.watching) {
      this.sync.setWatch({ status: 'idle' })
      return
    }
    this.watching = false
    if (this.timer) clearTimeout(this.timer)
    this.sync.setWatch({ nextCheckAt: null })
    if (this.sync.getSnapshot().busy) {
      this.sync.setWatch({ status: 'stopping' })
      this.journal.event('info', message('event.stopping'))
    } else this.finishStop()
  }

  /** Немедленно прекращает проверки (выход из программы). */
  halt(): void {
    this.watching = false
    if (this.timer) clearTimeout(this.timer)
    this.betsy?.stop()
  }

  /** Прогон синхронизации цеха: по всем Consum или только по изменившимся. */
  private runOnce(trigger: RunTrigger, only?: string[]): Promise<ActionResult> {
    return this.sync.syncOnce({ apply: this.settings.getSnapshot().write, trigger, only })
  }

  /** Снимок Consum цеха: файл → «время:размер» (`null` — недоступен). */
  private async snapAll(): Promise<Record<string, string | null>> {
    const files = this.atelier ? this.settings.consumFiles() : []
    const stamps = await Promise.all(files.map(fileStamp))
    return Object.fromEntries(files.map((f, i) => [f, stamps[i] ?? null]))
  }

  /** Одна проверка. */
  private async tick(): Promise<void> {
    if (!this.watching || this.ticking) return
    this.ticking = true
    try {
      await this.check()
    } finally {
      this.ticking = false
    }
    if (this.watching) this.scheduleNext()
    else this.finishStop()
  }

  /** У качества — просмотр Betsy; у цеха — Consum сравниваются со снимком, идут прогоны, затем мост с телефонами. */
  private async check(): Promise<void> {
    this.sync.setWatch({ lastCheckAt: Date.now() })
    // идёт прогон (печать из Betsy, «Запись», действие) или «Запись» ждёт очереди — слежение уступает: ни прогонов,
    // ни доски Betsy; снимок таблиц не обновляется — изменения увидит следующая проверка
    if (this.occupied) return
    if (this.betsyView) return this.betsy?.tick()
    // после «Старта» Consum только что скачаны (`readyToRead`) — второй раз не нужно
    if (this.remote?.active() && this.pending !== 'first') await this.remote.refreshConsums()
    if (!this.watching) return
    // первый прогон после «Старта» или после очистки журнала (занято — при следующей проверке)
    const trigger = this.pending
    if (trigger && !this.occupied) {
      this.pending = null
      this.lastSnap = await this.snapAll()
      await this.runOnce(trigger)
    }
    const cur = await this.snapAll()
    const changed: string[] = []
    for (const [f, v] of Object.entries(cur)) {
      const file = path.basename(f)
      const prev = this.lastSnap[f]
      if (v === null) {
        if (prev !== null && prev !== undefined) this.journal.event('warn', message('event.fileGone', { file }))
        this.lastSnap[f] = null
      } else if (v !== prev && this.sync.takeOwnWrite(f, v)) {
        // программа сама записала ID в этот Consum — это не изменение от оператора
        this.lastSnap[f] = v
      } else if (v !== prev) {
        if (prev === null) this.journal.event('info', message('event.fileBack', { file }))
        changed.push(f)
      }
    }
    const write = () => this.settings.getSnapshot().write
    if (changed.length) {
      await sleep(this.settings.getSnapshot().settleSec * 1000)
      // за паузу началась «Запись» — изменения остаются несверенными: их увидит проверка после неё
      if (!this.watching || this.occupied) return
      const seen = await this.snapAll()
      const { error } = await this.runOnce('changed', changed)
      // не начался: «Запись» успела раньше — тоже увидит проверка после неё
      if (error?.code !== 'event.busy') Object.assign(this.lastSnap, seen)
    }
    const pending = this.sync.getSnapshot().pending.filter((f) => !changed.includes(f))
    if (this.watching && pending.length && write() && (await this.editorsClosed(pending))) {
      await this.sync.syncOnce({ apply: true, trigger: 'retry', only: pending })
    }
    if (this.watching && this.bridge) await this.bridge.tick()
  }

  /** Закрыты ли Sarjele, Probe и эти Consum во всех редакторах. */
  private async editorsClosed(consums: readonly string[]): Promise<boolean> {
    const f = this.settings.files()
    const open = await Promise.all([f.sarjele, f.probe, ...consums].filter(Boolean).map(openInEditor))
    return !open.includes(true)
  }

  /** Завершение остановки (после прогона, который шёл в момент «Стоп»). */
  private finishStop(): void {
    if (this.watching) return
    this.pending = null
    this.betsy?.stop()
    this.sync.setWatch({ status: 'idle', nextCheckAt: null })
    this.journal.event('info', message('event.watchStopped'))
  }
}
