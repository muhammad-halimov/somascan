/**
 * Окна системы для вопросов оператору.
 */
import { dialog, type BrowserWindow } from 'electron'

/** Вопрос с подтверждением. */
export interface ConfirmOptions {
  title: string
  message: string
  ok: string
  cancel: string
}

/**
 * Подтверждение в окне системы: «Продолжить» / «Отмена», по умолчанию — отмена. Окно программы спрятано
 * (вызов из трея) — вопрос отдельным окном. macOS не показывает заголовок окна сообщения: там вопрос — крупно,
 * пояснение — под ним.
 * @returns Нажато «Продолжить».
 */
export async function confirmBox(win: BrowserWindow | null, { title, message, ok, cancel }: ConfirmOptions): Promise<boolean> {
  const body = process.platform === 'darwin' ? { message: title, detail: message } : { message }
  const options = { type: 'warning' as const, buttons: [ok, cancel], defaultId: 1, cancelId: 1, title, ...body }
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : null
  const r = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  return r.response === 0
}
