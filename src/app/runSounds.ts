/**
 * Звуки записи из Betsy (`drivesBetsy`: печать фиши, демонстрационная печать): мелодия начала, тихий такт, пока
 * запись идёт (окно Somasync в это время убрано, мышь оператора заблокирована — по звуку слышно, что работа идёт),
 * и мелодия конца — своя у удачной записи, ошибки и отмены.
 *
 * Тоны синтезируются (Web Audio): файлов звуков в программе нет. Играет окно — и спрятанное в трей
 * (`backgroundThrottling: false`, автозапуск звука без нажатия — `autoplayPolicy` в `host/MainWindow`).
 * Выключаются в «Расширенных → Система» (`sounds`): выключили во время записи — такт смолкает сразу.
 */
import { drivesBetsy, type RunOutcome } from '@/shared/protocol'
import { journalStore, runStore, settingsStore } from './state'

/** Нота: частота, Гц (0 — пауза), и длительность, мс. */
type Note = readonly [hz: number, ms: number]

/** Мелодия: форма волны, громкость, ноты. */
interface Melody {
  wave: OscillatorType
  volume: number
  notes: readonly Note[]
}

/**
 * Мелодии: начало — две ноты вверх, такт — тихий щелчок, удача — три ноты вверх, отмена — две вниз; ошибка — не
 * мелодия, а резкий низкий гудок «бип-бип-бууу» (квадратная волна), его не спутать с остальными.
 */
const TUNES = {
  start: { wave: 'sine', volume: 0.2, notes: [[523, 110], [784, 170]] },
  tick: { wave: 'sine', volume: 0.06, notes: [[880, 40]] },
  done: { wave: 'sine', volume: 0.2, notes: [[523, 110], [659, 110], [784, 240]] },
  cancelled: { wave: 'sine', volume: 0.2, notes: [[659, 120], [523, 220]] },
  failed: { wave: 'square', volume: 0.07, notes: [[220, 140], [0, 70], [220, 140], [0, 70], [147, 450]] },
} as const satisfies Record<string, Melody>

type Tune = keyof typeof TUNES

/** Мелодия конца по итогу прогона. */
const END: Record<RunOutcome, Tune> = { running: 'failed', wrote: 'done', planned: 'done', read: 'done', nothing: 'done', deferred: 'failed', cancelled: 'cancelled', failed: 'failed' }

/** Такт — раз в столько мс. */
const TICK_MS = 1500

let audio: AudioContext | null = null

/** Играет мелодию (если звуки включены): каждая нота — с мягким началом и затуханием. */
function play(tune: Tune): void {
  if (!settingsStore.getSnapshot().sounds) return
  audio ??= new AudioContext()
  void audio.resume()
  const { wave, volume, notes } = TUNES[tune] as Melody
  let at = audio.currentTime + 0.02
  for (const [hz, ms] of notes) {
    const end = at + ms / 1000
    if (!hz) {
      at = end
      continue
    }
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    tone.type = wave
    tone.frequency.value = hz
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(volume, at + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, end)
    tone.connect(gain).connect(audio.destination)
    tone.start(at)
    tone.stop(end + 0.02)
    at = end
  }
}

/** Идущая запись: номер последней записи журнала до её начала (итог — у прогона после него) и такт. */
let current: { after: number; tick: ReturnType<typeof setInterval> } | null = null

const lastId = (): number => journalStore.getSnapshot().at(-1)?.id ?? 0

/** Итог записи — прогона журнала после её начала; прогона нет (отменили до запуска движка) — отмена. */
function outcome(after: number): RunOutcome {
  const run = journalStore.getSnapshot().findLast((e) => e.kind === 'run' && e.id > after && drivesBetsy(e.trigger))
  return run?.kind === 'run' ? run.outcome : 'cancelled'
}

/** Начало и конец записи — по состоянию прогонов. */
function follow(): void {
  const writing = drivesBetsy(runStore.getSnapshot().busy)
  if (writing === !!current) return
  if (writing) {
    current = { after: lastId(), tick: setInterval(() => play('tick'), TICK_MS) }
    play('start')
    return
  }
  const { after, tick } = current!
  clearInterval(tick)
  current = null
  play(END[outcome(after)])
}

/** Начинает следить за записью из Betsy. Вызывается один раз после первого рендера. */
export function startRunSounds(): void {
  follow()
  runStore.subscribe(follow)
}
