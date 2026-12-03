/**
 * Замена файла (книги Excel, рапорта и фиши Betsy): временный файл `<файл>.tmp` → проверка, что он открывается →
 * подмена переименованием (одна атомарная операция: при сбое посреди записи оригинал остаётся целым). Не прошла
 * проверка (или запись) — временный файл удаляется, оригинал не тронут.
 *
 * Блокировку файла (`FileGuard`) берёт вызывающий.
 *
 * РИСК: подмена — переименование в той же папке; на сетевом диске без атомарного переименования сбой посреди
 * подмены может оставить и `<файл>.tmp`, и прежний файл (оригинал при этом цел).
 */
import fs from 'node:fs'
import ExcelJS from 'exceljs'

/** Проверка временного файла до подмены. */
export type TmpCheck = (tmp: string) => Promise<unknown>

/** Атомарная замена файла. */
export class SafeSave {
  /** Записывает книгу ExcelJS на место `file`. */
  static async workbook(file: string, workbook: ExcelJS.Workbook): Promise<void> {
    const tmp = await SafeSave.prepare(file, (to) => workbook.xlsx.writeFile(to), SafeSave.assertReadable)
    fs.renameSync(tmp, file)
  }

  /**
   * Записывает готовые байты (Consum правится прямо в XML, рапорт Betsy — в XML документа).
   * @param check Проверка временного файла до подмены (по умолчанию — открывается как книга Excel).
   */
  static async bytes(file: string, bytes: Uint8Array, check: TmpCheck = SafeSave.assertReadable): Promise<void> {
    const tmp = await SafeSave.prepare(file, async (to) => fs.writeFileSync(to, bytes), check)
    fs.renameSync(tmp, file)
  }

  /**
   * Записывает готовые байты на место `file`, а прежний файл оставляет рядом под именем `keep` (миграция таблицы
   * лаборатории: «Laborator.xlsx» → «Laborator Orig.xlsx»). Не удалась подмена — прежний файл возвращается на место.
   * Файла `keep` быть не должно.
   */
  static async bytesKeeping(file: string, bytes: Uint8Array, keep: string): Promise<void> {
    const tmp = await SafeSave.prepare(file, async (to) => fs.writeFileSync(to, bytes), SafeSave.assertReadable)
    fs.renameSync(file, keep)
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      fs.renameSync(keep, file)
      throw error
    }
  }

  /**
   * Пишет `<file>.tmp` и проверяет его; не вышло — временный файл удаляется, ошибка идёт дальше.
   * @returns Путь временного файла.
   */
  private static async prepare(file: string, write: (tmp: string) => Promise<unknown>, check: TmpCheck): Promise<string> {
    const tmp = `${file}.tmp`
    try {
      await write(tmp)
      await check(tmp)
      return tmp
    } catch (error) {
      fs.rmSync(tmp, { force: true })
      throw error
    }
  }

  /** Проверяет, что файл открывается как книга. */
  private static async assertReadable(file: string): Promise<void> {
    await new ExcelJS.Workbook().xlsx.readFile(file)
  }
}
