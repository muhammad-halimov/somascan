/**
 * Отмена прогона по просьбе программы: главный процесс пишет строку `ENGINE_CANCEL` в stdin движка («Запись» нажата
 * ещё раз). Прогон проверяет сигнал там, где его можно бросить без вреда (между шагами, в паузах), и завершается
 * кодом `ENGINE_EXIT.cancelled`; начатое сохранение файла доводится до конца.
 */
import { ENGINE_CANCEL } from '@/shared/protocol'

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

/**
 * Сигнал отмены из stdin движка. Чтение stdin не держит процесс: прогон закончился — движок завершается.
 */
export function cancelSignal(input: NodeJS.ReadStream): AbortSignal {
  const controller = new AbortController()
  let text = ''
  input.setEncoding('utf8')
  input.on('data', (chunk: string) => {
    text = (text + chunk).slice(-64)
    if (text.split('\n').some((line) => line.trim() === ENGINE_CANCEL)) controller.abort()
  })
  input.on('error', () => undefined)
  ;(input as { unref?: () => void }).unref?.()
  return controller.signal
}
