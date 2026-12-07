/**
 * Отмена прогона по просьбе программы: главный процесс пишет строку `ENGINE_CANCEL` в stdin движка («Запись» нажата
 * ещё раз). Прогон проверяет сигнал там, где его можно бросить без вреда (между шагами, в паузах), и завершается
 * кодом `ENGINE_EXIT.cancelled`; начатое сохранение файла доводится до конца.
 *
 * Тем же путём приходит разрешение начать запасной запуск (`ENGINE_GO`, см. `hostCommands`): движок, запущенный
 * заранее, ждёт его; главный процесс закрыл stdin, не разрешив, — прогон отменён (движок не остаётся сиротой).
 */
import { ENGINE_CANCEL, ENGINE_GO } from '@/shared/protocol'

/** Прогон отменён. */
export class CancelledError extends Error {
  constructor() {
    super('cancelled')
    this.name = 'CancelledError'
  }
}

/** @throws {CancelledError} Отмена уже запрошена. */
export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CancelledError()
}

/**
 * Ждёт `promise`, но не дольше отмены. Готовое после отмены отдаётся `late` (закрыть то, что уже не нужно).
 * @throws {CancelledError} Отмена пришла раньше.
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined, late: (value: T) => void = () => undefined): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new CancelledError())
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', cancel)
        if (signal.aborted) late(value)
        else resolve(value)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', cancel)
        reject(e)
      },
    )
  })
}

/** Команды главного процесса движку (строки stdin). */
export interface HostCommands {
  /** Отмена прогона (`ENGINE_CANCEL`); у запасного запуска — и stdin, закрытый до разрешения начать. */
  signal: AbortSignal
  /** Разрешение начать запасной запуск (`ENGINE_GO`). */
  go: Promise<void>
  /** Прогон закончился: stdin больше не держит процесс (запасной запуск, не дождавшийся разрешения, — тоже). */
  release(): void
}

/** Сколько знаков незаконченной строки stdin помнить (команды короткие). */
const LINE_TAIL = 64

/**
 * Команды главного процесса из stdin движка: отмена и — у запасного запуска (`standby`) — разрешение начать.
 * Чтение stdin не держит процесс (прогон закончился — движок завершается), кроме ожидания разрешения: пока оно
 * не пришло, движок жив, а закрытый stdin (главного процесса больше нет) — отмена.
 * @param onGo Разрешение получено (один раз): движок подтверждает его главному процессу.
 */
export function hostCommands(input: NodeJS.ReadStream, standby = false, onGo: () => void = () => undefined): HostCommands {
  const controller = new AbortController()
  let allowed = false
  let allow: () => void = () => undefined
  const go = new Promise<void>((resolve) => (allow = resolve))
  const release = () => (input as { unref?: () => void }).unref?.()
  let tail = ''
  input.setEncoding('utf8')
  input.on('data', (chunk: string) => {
    const lines = (tail + chunk).split('\n')
    // незаконченная строка тоже может быть командой (отмена без перевода строки)
    tail = (lines.at(-1) ?? '').slice(-LINE_TAIL)
    for (const line of lines.map((l) => l.trim())) {
      if (line === ENGINE_CANCEL) controller.abort()
      else if (line === ENGINE_GO && standby && !allowed) {
        allowed = true
        onGo()
        allow()
      }
    }
    if (allowed || controller.signal.aborted) release()
  })
  const closed = () => {
    // главный процесс закрыл stdin (или он оборвался), не разрешив начать: запасной запуск не нужен
    if (standby && !allowed) controller.abort()
    release()
  }
  input.on('end', closed)
  input.on('close', closed)
  input.on('error', closed)
  if (!standby) release()
  return { signal: controller.signal, go, release }
}

/** Сигнал отмены из stdin движка (без запасного запуска). */
export function cancelSignal(input: NodeJS.ReadStream): AbortSignal {
  return hostCommands(input).signal
}
