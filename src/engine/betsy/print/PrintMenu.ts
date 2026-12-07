/**
 * Меню Print главного окна Betsy и шаблон фиши: меню открывается стрелкой справа на кнопке Print; шаблон —
 * поле «Label-Layout» → список шаблонов (листая вниз, затем вверх) → нужный, затем проверка, что он применился.
 * Открытое меню не открывается заново, открытый список — тоже (повторный щелчок закрыл бы его).
 * Кнопка Print находится один раз на окно Betsy (поиск по окну — до секунды, а меню за печать открывается 4 раза);
 * её место читается заново после каждого `attach` одним запросом (окно могли развернуть или сдвинуть) и дальше,
 * пока идёт печать, не меняется.
 */
import { message } from '@/shared/messages'
import { fail, midY, shown, type BetsyScreen } from './BetsyScreen'
import { OFFSETS, PAGES, PRINT_MENU, WAIT } from './BetsySpec'
import type { UiElement } from './windows/WinDriver'

/** Кнопка Print в главном окне Betsy. */
const PRINT_BUTTON = { type: 'MenuItem', name: PRINT_MENU.button } as const

/** Шаблон в строке списка: значение без «;» на конце. */
const listText = (e: UiElement) => (e.value ?? e.name).replace(/;+$/, '')

/** Меню Print и шаблон «Label-Layout». */
export class PrintMenu {
  private readonly screen: BetsyScreen

  /** Кнопка Print: находится один раз на окно Betsy. */
  private button: UiElement | null = null
  /** Стрелка кнопки Print сейчас или `null` — место кнопки ещё не читалось после `attach`. */
  private arrow: [number, number] | null = null

  constructor(screen: BetsyScreen) {
    this.screen = screen
  }

  /** Забывает кнопку Print (окно Betsy сменилось, драйвер забыл элементы). */
  forget(): void {
    this.button = null
    this.arrow = null
  }

  /** Окно Betsy найдено заново (`attach`): кнопка та же, её место перечитывается. */
  moved(): void {
    this.arrow = null
  }

  /** Находит кнопку Print заранее (пока оператор подтверждает запись): перед щелчком останется прочитать её место. */
  async locate(): Promise<void> {
    this.button ??= await this.screen.inMain(PRINT_BUTTON)
  }

  /**
   * Стрелка кнопки Print главного окна (у правого края кнопки): её щелчок открывает меню.
   * @throws {MessageError} Кнопки Print нет.
   */
  async printArrow(): Promise<[number, number]> {
    if (this.arrow) return this.arrow
    const started = Date.now()
    let button = await this.screen.placed(this.button, PRINT_BUTTON)
    if (button && !shown(button.rect)) {
      // кнопка есть, но не видна (одноимённая скрытая, обзор сделан при свёрнутом окне): ищется видимая
      this.screen.forgetSurvey()
      button = await this.screen.inMain(PRINT_BUTTON, true)
    }
    this.button = button
    // кнопки нет или её не видно (окно Betsy свёрнуто): щёлкать некуда
    if (!button || !shown(button.rect)) throw fail(message('betsyPrint.noPrint'))
    const { rect } = button
    this.arrow = [rect[2] - OFFSETS.arrow, midY(rect)]
    this.screen.log.detail(`кнопка ${PRINT_MENU.button}: ${Date.now() - started} мс`)
    return this.arrow
  }

  /**
   * Открывает меню Print (стрелка справа на кнопке), если оно не открыто.
   * @returns Пункт «Label-Layout». @throws {MessageError} Меню не открылось.
   */
  async openPrint(): Promise<UiElement> {
    const { screen } = this
    const popups = await screen.popups()
    // всплывающее окно с пунктами меню — меню, возможно, уже открыто; без них (подсказка ячейки под курсором) — нет
    if (popups.length && (await screen.driver.find(popups, { type: 'MenuItem', first: true })).length) {
      const open = await screen.waitElement('MenuItem', { name: PRINT_MENU.labelLayout }, WAIT.glance)
      if (open) return open
    }
    await screen.clickAt(await this.printArrow(), `${PRINT_MENU.button} ▾`)
    const item = await screen.waitElement('MenuItem', { name: PRINT_MENU.labelLayout }, WAIT.menu)
    if (!item) throw fail(message('betsyPrint.menuNotOpened'))
    return item
  }

  /** Поле «Label-Layout» в меню Print (внешнее «Editing control», иначе любое поле). */
  private async labelEdit(timeoutMs: number): Promise<UiElement | null> {
    const { screen } = this
    return (await screen.waitElement('Edit', { name: PRINT_MENU.labelEdit }, timeoutMs)) ?? (await screen.waitElement('Edit', {}, WAIT.instant))
  }

  /** Поле шаблона и его значение. */
  private async readTemplate(): Promise<{ edit: UiElement; value: string }> {
    const { screen } = this
    const label = await this.openPrint()
    let edit = await this.labelEdit(WAIT.fieldBefore)
    if (!edit) {
      await screen.click(label)
      edit = await screen.until(() => this.labelEdit(WAIT.instant), WAIT.field)
    }
    if (!edit) throw fail(message('betsyPrint.noLabelField'))
    return { edit, value: await screen.valueOf(edit) }
  }

  /** Открытый список шаблонов: таблица с колонкой «Name». */
  private async templateList(): Promise<UiElement | null> {
    const { screen } = this
    for (const root of await screen.popups()) {
      for (const table of await screen.driver.find(root, { type: 'Table' })) {
        if (await screen.first(table.id, { type: 'Header', name: PRINT_MENU.listHeader })) return table
      }
    }
    return null
  }

  /** Видимые строки списка шаблонов. */
  private listItems(table: UiElement): Promise<UiElement[]> {
    return this.screen.driver.find(table.id, { type: 'DataItem', visible: true, values: true })
  }

  /** Открывает список шаблонов один раз (открытый не трогается — повторный клик закрыл бы его). */
  private async openTemplateList(edit: UiElement): Promise<UiElement | null> {
    const { screen } = this
    const open = await this.templateList()
    if (open) return open
    const arrow = await screen.waitElement('Button', { name: PRINT_MENU.listOpen }, WAIT.glance)
    if (arrow) await screen.click(arrow, `${PRINT_MENU.labelLayout} ▾`)
    else await screen.clickAt([edit.rect[2] - OFFSETS.arrow, midY(edit.rect)], `${PRINT_MENU.labelLayout} ▾ (край поля)`)
    const list = await screen.until(() => this.templateList(), WAIT.list)
    if (list) return list
    // кнопка стала «Close» — список открыт, ещё грузится
    if (await screen.waitElement('Button', { name: PRINT_MENU.listClose }, WAIT.glance)) return screen.until(() => this.templateList(), WAIT.list)
    screen.log.detail('список не открылся — клик по полю')
    await screen.click(edit, `поле ${PRINT_MENU.labelLayout}`)
    return screen.until(() => this.templateList(), WAIT.list)
  }

  /**
   * Выбирает шаблон «Label-Layout» в меню Print (уже выбран — ничего не делает).
   * @throws {MessageError} Списка нет, шаблон не найден или не применился.
   */
  async setTemplate(template: string): Promise<void> {
    const { screen } = this
    const current = await this.readTemplate()
    screen.log.detail(`шаблон сейчас: ${current.value}`)
    if (current.value === template) return
    const table = await this.openTemplateList(current.edit)
    if (!table) throw fail(message('betsyPrint.templateList'))
    // список длинный и прокручивается: вниз, потом вверх
    const read = async () => {
      const items = await this.listItems(table)
      return { key: items.map(listText).join('\n'), value: items }
    }
    let page = await read()
    let item = page.value.find((e) => listText(e) === template)
    for (const [direction, times] of PAGES.list) {
      for (let k = 0; !item && k < times; k++) {
        const now = await screen.scroll(table, direction, PRINT_MENU.labelLayout, page.key, read)
        if (!now) break
        page = now
        item = now.value.find((e) => listText(e) === template)
      }
      if (item) break
    }
    if (!item) {
      screen.log.detail(`видимые шаблоны: ${page.value.map(listText).join(' | ')}`)
      throw fail(message('betsyPrint.templateNotFound', { template }))
    }
    await screen.click(item, 'шаблон')
    // проверка без повторного открытия меню: поле видно, пока меню Print открыто
    const applied = await screen.until(async () => {
      const edit = await this.labelEdit(WAIT.instant)
      return edit && (await screen.valueOf(edit)) === template
    }, WAIT.applied)
    const value = applied ? template : (await this.readTemplate()).value
    screen.log.detail(`шаблон после выбора: ${value}`)
    if (value !== template) throw fail(message('betsyPrint.templateNotApplied', { template }))
  }
}
