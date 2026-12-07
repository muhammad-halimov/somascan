/**
 * Печать фиши в DOCX: Print → «Print label» → Preview → File → Export Document ▸ DOCX File → DOCX Export Options (OK)
 * → Save As (полный путь значением поля) → «Да» на замену → «Нет» на «открыть файл?» → Preview закрывается.
 * Перед печатью — не открыт ли уже Preview или окно экспорта (`preflight`).
 *
 * Отмена печати проверяется в паузах; уборка окон (Preview, окна экспорта) и всё после «Save» доводятся до конца
 * (`BetsyScreen.uninterrupted`): нажатое «Save» — Betsy пишет фишу, она должна дописаться и обработаться.
 *
 * РИСК: «Export Document» открывает подменю только наведением: щелчок по пункту экспортирует в PDF.
 */
import fs from 'node:fs'
import { message } from '@/shared/messages'
import { CancelledError } from '../../Cancel'
import { stepName, type PrintStep } from './BetsyDesk'
import { fail, IDNO, IDYES, midX, midY, WM_CLOSE, type BetsyScreen } from './BetsyScreen'
import { BUTTONS, OFFSETS, PAUSE, PREVIEW, PRINT_MENU, SAVE_AS_NAME, WAIT, WINDOWS } from './BetsySpec'
import type { PrintMenu } from './PrintMenu'
import type { UiElement, WinInfo } from './windows/WinDriver'

/** Сколько кнопок Preview показывать в «Подробно», если крестика среди них нет. */
const PREVIEW_BUTTONS_SHOWN = 40

/** Экспорт в DOCX не удался на шаге. */
const exportFailed = (step: PrintStep) => fail(message('betsyPrint.exportFailed', { step: stepName(step) }))

/** Окно Preview печати. */
const isPreview = (w: WinInfo) => w.title.startsWith(WINDOWS.preview)

/** Печать фиши в DOCX. */
export class DocxExport {
  private readonly screen: BetsyScreen
  private readonly menu: PrintMenu

  constructor(screen: BetsyScreen, menu: PrintMenu) {
    this.screen = screen
    this.menu = menu
  }

  /**
   * Перед печатью: не открыт ли Preview или окно экспорта.
   * @throws {MessageError} Открыто — печать не начинается.
   */
  async preflight(): Promise<void> {
    const { screen } = this
    if (await screen.findWindow(isPreview, 0)) throw fail(message('betsyPrint.previewOpen'))
    if (await screen.findWindow((w) => w.title.endsWith(WINDOWS.exportOptions) || w.title === WINDOWS.exportQuestion, 0)) throw fail(message('betsyPrint.exportOpen'))
  }

  /**
   * Print label → Preview → DOCX в `file` → Preview закрывается.
   * @returns Создан ли файл.
   */
  async printDocx(template: string, file: string): Promise<boolean> {
    const { screen } = this
    let printLabel = await screen.waitElement('MenuItem', { name: PRINT_MENU.printLabel }, WAIT.printLabel)
    if (!printLabel) {
      await this.menu.openPrint()
      printLabel = await screen.waitElement('MenuItem', { name: PRINT_MENU.printLabel }, WAIT.menuAgain)
    }
    if (!printLabel) throw fail(message('betsyPrint.noMenuItem', { item: PRINT_MENU.printLabel }))
    screen.log.step('printLabel')
    await screen.click(printLabel, PRINT_MENU.printLabel)
    const preview = await this.waitPreview()
    if (!preview) throw fail(message('betsyPrint.noPreview'))
    screen.log.detail(`Preview: ${preview.title}`)
    if (!preview.title.includes(template)) screen.log.detail('! в заголовке Preview не тот шаблон')
    await screen.pause(PAUSE.preview)
    try {
      await this.exportDocx(preview, file)
    } finally {
      // ошибка закрытия не заслоняет ошибку экспорта
      await this.closePreview(preview).catch((e: Error) => screen.log.detail(`! Preview: ${e.message}`))
    }
    return screen.uninterrupted(() => this.fileReady(file))
  }

  /** Preview после «Print label»; отмена, пока его нет, — он ещё ждётся, чтобы его закрыть. */
  private async waitPreview(): Promise<WinInfo | null> {
    const { screen } = this
    try {
      return await screen.findWindow(isPreview, WAIT.preview, WAIT.beat)
    } catch (e) {
      if (!(e instanceof CancelledError)) throw e
      const late = await screen.uninterrupted(() => screen.findWindow(isPreview, WAIT.previewLate))
      if (late) await this.closePreview(late)
      throw e
    }
  }

  /** Файл записан: есть и не растёт (до `WAIT.fileStable`). */
  private async fileReady(file: string): Promise<boolean> {
    const { screen } = this
    screen.log.step('checkFile')
    const size = () => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
    let last = -1
    for (const end = Date.now() + WAIT.fileStable; Date.now() < end; ) {
      const now = size()
      if (now > 0 && now === last) break
      last = now
      await screen.pause(PAUSE.file)
    }
    screen.log.detail(`файл: ${file} — ${size() > 0 ? `${size()} байт` : 'не создан'}`)
    return size() > 0
  }

  /** Открыто ли окно другого экспорта (не DOCX): отменяет его. */
  private async wrongExport(): Promise<boolean> {
    const { screen } = this
    const w = await screen.findWindow((x) => x.title.endsWith(WINDOWS.exportOptions) && x.title !== WINDOWS.docxOptions, 0)
    if (!w) return false
    screen.log.detail(`! открылось «${w.title}» — отмена`)
    if (!(await screen.clickButton(w.h, BUTTONS.cancel))) await screen.driver.post(w.h, WM_CLOSE)
    return true
  }

  /** Preview → File → Export Document ▸ DOCX File → OK → Save As → «Да» на замену → «Нет» на «открыть файл?». */
  private async exportDocx(preview: WinInfo, file: string): Promise<void> {
    await this.openFileMenu(preview)
    await this.chooseDocx(() => this.screen.popups([preview.h]))
    const saveAs = await this.confirmOptions()
    await this.fillSaveAs(saveAs, file)
    // «Save» нажата — Betsy пишет фишу: дальше и при отмене до конца, иначе фиша останется без обработки
    await this.screen.uninterrupted(() => this.afterSave(saveAs))
  }

  /** Preview — вперёд, щелчок по меню File. */
  private async openFileMenu(preview: WinInfo): Promise<void> {
    const { screen } = this
    const root = await screen.driver.root(preview.h)
    screen.log.step('previewFile')
    await screen.driver.foreground(preview.h).catch(() => false)
    await screen.pause(PAUSE.focus)
    const fileMenu = await screen.until(async () => (root === null ? null : await screen.first(root, { type: 'MenuItem', name: PREVIEW.file, visible: true })), WAIT.previewMenu)
    if (!fileMenu) throw exportFailed('previewFile')
    await screen.click(fileMenu, PREVIEW.file)
  }

  /**
   * Меню File → Export Document ▸ DOCX File (`menus` — открытые меню Preview).
   * @throws {MessageError} Подменю не открылось или открылся другой экспорт.
   */
  private async chooseDocx(menus: () => Promise<number[]>): Promise<void> {
    const { screen } = this
    screen.log.step('exportDocx')
    const exportItem = await screen.waitElement('MenuItem', { prefix: PREVIEW.exportDocument }, WAIT.menu, menus)
    if (!exportItem) throw exportFailed('exportDocx')
    const docx = await this.docxSubmenu(exportItem, menus)
    if (await this.wrongExport()) throw exportFailed('exportDocx')
    if (!docx) throw exportFailed('exportDocx')
    // к «DOCX File» — сначала вправо на высоте «Export Document», затем к пункту (не наискось через меню File)
    const x = docx.rect[0] + OFFSETS.submenuItem
    await screen.driver.move(x, midY(exportItem.rect))
    await screen.pause(PAUSE.move)
    await screen.driver.move(x, midY(docx.rect))
    await screen.pause(PAUSE.move)
    await screen.click(docx, PREVIEW.docx)
  }

  /**
   * Подменю «Export Document» — наведением, не щелчком (щелчок — экспорт в PDF): курсор — к правому краю пункта;
   * не открылось — стрелка вправо, затем щелчок по стрелке ▸.
   * @returns Пункт «DOCX File» или `null`.
   */
  private async docxSubmenu(exportItem: UiElement, menus: () => Promise<number[]>): Promise<UiElement | null> {
    const { screen } = this
    const { driver, log } = screen
    const r = exportItem.rect
    const y = midY(r)
    await driver.move(midX(r), y)
    await screen.pause(PAUSE.move)
    await driver.move(r[2] - OFFSETS.submenu, y)
    log.detail('наведение на Export Document… (без щелчка)')
    let docx = await screen.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenu, menus)
    if (!docx) {
      log.detail('подменю не открылось — стрелка вправо')
      await driver.press('right')
      docx = await screen.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenu, menus)
    }
    if (!docx) {
      log.detail('подменю не открылось — щелчок по стрелке ▸')
      await driver.click(r[2] - OFFSETS.submenuArrow, y)
      docx = await screen.waitElement('MenuItem', { prefix: PREVIEW.docx }, WAIT.submenuClick, menus)
    }
    return docx
  }

  /**
   * DOCX Export Options: OK (не открылось — Enter; кнопки нет — Enter в окне).
   * @returns Окно Save As. @throws {MessageError} Окно параметров или Save As не открылось.
   */
  private async confirmOptions(): Promise<WinInfo> {
    const { screen } = this
    const { driver, log } = screen
    log.step('exportOptions')
    const isOptions = (w: WinInfo) => w.title === WINDOWS.docxOptions
    let options = await screen.findWindow(isOptions, WAIT.options)
    if (!options && (await this.wrongExport())) throw exportFailed('exportOptions')
    if (!options) {
      log.detail('диалог не открылся — Enter')
      await driver.press('enter')
      options = await screen.findWindow(isOptions, WAIT.optionsAgain)
    }
    if (!options) throw exportFailed('exportOptions')
    if (!(await screen.clickButton(options.h, BUTTONS.ok))) {
      await driver.foreground(options.h)
      await screen.pause(PAUSE.settle)
      await driver.press('enter')
    }
    const saveAs = await screen.findWindow((w) => w.cls === WINDOWS.dialogClass && w.title !== WINDOWS.exportQuestion && !w.title.includes(WINDOWS.confirm), WAIT.saveAs)
    if (!saveAs) throw exportFailed('saveAs')
    return saveAs
  }

  /**
   * Save As: полный путь — в поле имени файла, проверка, «Save».
   * @throws {MessageError} Поля нет или в нём не тот путь («Save» не нажимается).
   */
  private async fillSaveAs(saveAs: WinInfo, file: string): Promise<void> {
    const { screen } = this
    const { driver, log } = screen
    log.step('saveAs')
    log.detail(`окно: «${saveAs.title}»`)
    await driver.foreground(saveAs.h)
    await screen.pause(PAUSE.settle)
    const saveRoot = await driver.root(saveAs.h)
    const name = saveRoot === null ? undefined : (await driver.find(saveRoot, { type: 'Edit' })).find((e) => e.aid === SAVE_AS_NAME)
    if (!name) throw exportFailed('saveAs')
    await screen.click(name, 'поле File name')
    const same = (text: string) => text.trim().toLowerCase() === file.toLowerCase()
    // путь — значением поля: набор клавишами сбивает автодополнение проводника (лишние или потерянные знаки);
    // не вышло — клавишами
    await driver.setValue(name.id, file).catch((e: Error) => log.detail(`! значение поля: ${e.message}`))
    await screen.pause(PAUSE.field)
    let typed = await screen.valueOf(name)
    log.detail(`в поле: ${typed}`)
    if (!same(typed)) {
      log.detail('путь не совпал — набор клавишами')
      await driver.press('control', 'a')
      await driver.press('backspace')
      await driver.type(file)
      await screen.pause(PAUSE.field)
      typed = await screen.valueOf(name)
      log.detail(`в поле: ${typed}`)
    }
    // в поле не тот путь — «Save» не нажимается: проводник ответил бы «недопустимое имя» или сохранил не туда
    if (!same(typed)) throw fail(message('betsyPrint.saveAsPath', { path: file, typed }))
    if (!(await screen.clickButton(saveAs.h, BUTTONS.save))) await driver.press('enter')
  }

  /** После «Save»: «Да» на замену файла, «Нет» на «открыть файл?». */
  private async afterSave(saveAs: WinInfo): Promise<void> {
    const { screen } = this
    if (!(await screen.gone(saveAs.h, WAIT.saveClosed)) && !(await screen.findWindow((w) => w.title.includes(WINDOWS.confirm), 0))) throw exportFailed('saveAs')

    const isConfirm = (w: WinInfo) => w.cls === WINDOWS.dialogClass && w.title.includes(WINDOWS.confirm)
    let next = await screen.findWindow((w) => isConfirm(w) || w.title === WINDOWS.exportQuestion, WAIT.exported, WAIT.beatLong)
    if (next && isConfirm(next)) {
      screen.log.step('confirmSave')
      if (!(await screen.answer(next, BUTTONS.yes, IDYES))) throw exportFailed('confirmSave')
      next = null
    }

    screen.log.step('openQuestion')
    const question = next ?? (await screen.findWindow((w) => w.title === WINDOWS.exportQuestion, WAIT.exported, WAIT.beatLong))
    if (!question) screen.log.detail('окна Export с вопросом нет')
    else if (!(await screen.answer(question, BUTTONS.no, IDNO))) throw exportFailed('openQuestion')
  }

  /**
   * Закрывает Preview красным крестиком («Exit»), иначе — WM_CLOSE; сначала — оставшиеся окна экспорта (ошибка,
   * отмена). Доводится до конца и при отмене.
   */
  private closePreview(preview: WinInfo): Promise<void> {
    return this.screen.uninterrupted(async () => {
      this.screen.log.step('closePreview')
      await this.closeExportDialogs()
      await this.closePreviewWindow(preview)
    })
  }

  /** Окна экспорта: «Нет» на «открыть файл?», остальные (DOCX Export Options, Save As, Confirm) — как «Отмена». */
  private async closeExportDialogs(): Promise<void> {
    const { screen } = this
    for (const w of await screen.windows().catch((): WinInfo[] => [])) {
      if (w.title === WINDOWS.exportQuestion) await screen.answer(w, BUTTONS.no, IDNO).catch(() => false)
      else if (w.cls === WINDOWS.dialogClass || w.title.endsWith(WINDOWS.exportOptions)) {
        screen.log.detail(`закрытие «${w.title}»`)
        await screen.driver.post(w.h, WM_CLOSE).catch(() => false)
        await screen.pause(PAUSE.settle)
      }
    }
  }

  /** Крестик Preview (в панели у верха окна), иначе — WM_CLOSE; не закрылся — WM_CLOSE ещё раз. */
  private async closePreviewWindow(preview: WinInfo): Promise<void> {
    const { screen } = this
    const { driver, log } = screen
    const root = await driver.root(preview.h).catch(() => null)
    let exit: UiElement | null = null
    if (root !== null) {
      const buttons = await driver.find(root, { type: 'Button', visible: true }).catch((): UiElement[] => [])
      exit = buttons.find((b) => (PREVIEW.exit as readonly string[]).includes(b.name) && b.rect[1] < preview.rect[1] + PREVIEW.exitBand) ?? null
      if (!exit) log.detail(`кнопки Preview: ${buttons.slice(0, PREVIEW_BUTTONS_SHOWN).map((b) => b.name).join(', ')}`)
    }
    if (exit) await screen.click(exit, 'Close Preview')
    else await driver.post(preview.h, WM_CLOSE)
    if (await screen.gone(preview.h, WAIT.previewClosed)) return
    await driver.post(preview.h, WM_CLOSE)
    if (!(await screen.gone(preview.h, WAIT.previewClosed))) log.detail('! Preview не закрылся')
  }
}
