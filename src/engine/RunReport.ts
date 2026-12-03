/**
 * Отчёт прогона: технический текст и итог для окна (`RunSummary`, коды сообщений).
 *
 * Технический текст — для `log.txt` и «Подробно» в журнале окна. Строки — сообщения с кодом и уровнем
 * (`TECH_MARK` + JSON в stdout): текст подставляет главный процесс на языке интерфейса, по уровню строка
 * раскрашивается. Без кода выходят только данные (метки копий) и стек ошибки. Итог (`summary`) пишется
 * в `JSON_OUT`: по нему окно строит понятную карточку прогона.
 */
import { formatRu, message, type Message, type MessageCode, type MessageParam } from '@/shared/messages'
import { emptySummary, TECH_MARK, type RunSummary, type SummaryShortage, type TechLevel } from '@/shared/protocol'
import { restoreArgs, type BackupFile } from './FileGuard'
import { heatGroupKey } from './planning/HeatForm'
import { idActions, isRealLine, type PlanAction, type PlanLine, type PlanMode, type PlanResult } from './planning/Planner'
import type { Workspace } from './Workspace'

/** Куда идёт технический текст. */
export interface TextSink {
  /** Обычная строка без перевода (stdout): данные, пустая строка. */
  line(text?: string): void
  /** Строка без перевода в stderr: стек ошибки. */
  warn(text: string): void
  /**
   * Строка-сообщение: текст на языке интерфейса подставит главный процесс.
   * @param stream Куда строка относится: `err` — предупреждения и ошибки (как stderr).
   */
  msg(level: TechLevel, m: Message, stream?: 'out' | 'err'): void
}

/** Текст в консоль процесса. */
export const consoleSink: TextSink = {
  line: (text = '') => console.log(text),
  warn: (text) => console.warn(text),
  msg: (level, m) => console.log(TECH_MARK + JSON.stringify({ level, msg: m })),
}

/** Текст в память (для проверок). */
export class MemorySink implements TextSink {
  readonly lines: string[] = []
  readonly warnings: string[] = []

  line(text = ''): void {
    this.lines.push(...text.split('\n'))
  }

  warn(text: string): void {
    this.warnings.push(text)
  }

  /** Сообщения — по-русски, предупреждения и ошибки — к `warnings`. */
  msg(_level: TechLevel, m: Message, stream: 'out' | 'err' = 'out'): void {
    if (stream === 'err') this.warn(formatRu(m))
    else this.line(formatRu(m))
  }
}

/** Подписи режимов блока в техническом тексте. */
const MODE_LABEL: Record<PlanMode, Message> = { update: message('tech.mode.update'), fill: message('tech.mode.fill'), create: message('tech.mode.create') }

/** Описание действия с ID в техническом тексте. */
function describeAction(a: PlanAction): Message {
  const r = a.res
  if (r.kind === 'migrate') return message('tech.idAction.migrate', { title: r.block.title })
  if (r.kind === 'new') return message('tech.idAction.new')
  if (r.rename) return message('tech.idAction.rename', { name: a.it.name })
  if (r.adopt && !r.backfill) return message('tech.idAction.adopt')
  return message('tech.idAction.backfill')
}

/** Список в кавычках: «A», «B». */
const quoted = (names: readonly string[]) => names.map((x) => `«${x}»`).join(', ')

/** Действие с ID для итога. */
function idAction(a: PlanAction): RunSummary['ids'][number]['action'] {
  const r = a.res
  if (r.kind === 'migrate') return 'linked'
  if (r.kind === 'new') return 'created'
  if (r.rename) return 'renamed'
  if (r.adopt && !r.backfill) return 'adopted'
  return 'backfill'
}

/** Старые плавки группы «Ø|форма», пропущенные правилом «с последней» (`HeatAllocator.skippedOld`). */
interface OldHeats {
  /** Ключ группы: «25|Bara» (`heatGroupKey`). */
  key: string
  dia: string
  form: string
  heats: string[]
}

/** Что показывает план — считается один раз для технического текста и итога. */
interface PlanDigest {
  /** Проекты Consum, которые не настроены. */
  unmapped: string[]
  /** Листы Sarjele, которые появятся. */
  newSheets: string[]
  /** Действия с ID. */
  acts: PlanAction[]
  /** Нехватка по группам «Ø|форма»: кг, элементы (без повторов), остатки — у первой нехватки группы. */
  shortages: SummaryShortage[]
  /** Пропущенные старые плавки групп, по которым есть строки плана (только у правила «с последней»). */
  oldHeats: OldHeats[]
}

/** Сводка плана (см. `PlanDigest`). */
function digest(ws: Workspace, result: PlanResult): PlanDigest {
  const { items, catalog } = ws
  const unmapped = [...new Set(items.filter((i) => i.project && !catalog.get(i.project)).map((i) => i.project!))]
  const sheets = [...result.actions.filter((a) => a.res.kind === 'new' && a.res.newSheet).map((a) => catalog.sheetOf(a.it.project!)), ...catalog.missingSheets()]
  const newSheets = [...new Set(sheets)].filter((x): x is string => !!x)
  const groups = new Map<string, SummaryShortage>()
  for (const x of result.shortages) {
    const key = heatGroupKey(x.dia, x.form)
    const e = groups.get(key) ?? { dia: x.dia, form: x.form, kg: 0, elements: [], free: x.free, closedLeft: x.closedLeft }
    e.kg += x.kg
    if (!e.elements.includes(x.element)) e.elements.push(x.element)
    groups.set(key, e)
  }
  // группа плавки → первая строка плана этой группы
  const planned = new Map<string, PlanLine>()
  for (const p of result.plan) {
    for (const l of p.lines) {
      const key = heatGroupKey(l.dia, l.form)
      if (!planned.has(key)) planned.set(key, l)
    }
  }
  const oldHeats = result.allocator.rule !== 'latest' ? [] : [...result.skippedOld].flatMap(([key, heats]) => {
    const line = planned.get(key)
    return line ? [{ key, dia: String(line.dia), form: line.form, heats }] : []
  })
  return { unmapped, newSheets, acts: idActions(result.actions), shortages: [...groups.values()], oldHeats }
}

/** Отчёт одного прогона. */
export class RunReport {
  readonly summary: RunSummary
  private readonly out: TextSink

  constructor(out: TextSink, command: RunSummary['command'], applied: boolean) {
    this.out = out
    this.summary = emptySummary(command, applied)
  }

  /** Строка без перевода (данные). */
  line(text = ''): void {
    this.out.line(text)
  }

  /** Строка технического текста по коду. */
  say(code: MessageCode, params?: Record<string, MessageParam>, level: TechLevel = 'info'): void {
    this.out.msg(level, message(code, params))
  }

  /** Предупреждение по коду (как stderr), в итог не попадает. */
  caution(code: MessageCode, params?: Record<string, MessageParam>): void {
    this.out.msg('warn', message(code, params), 'err')
  }

  /** Предупреждение: `! текст` (как stderr) и (по умолчанию) в итог. */
  warning(m: Message, toSummary = true): void {
    if (toSummary) this.summary.warnings.push(m)
    this.out.msg('warn', message('tech.warning', { text: m }), 'err')
  }

  /** Заметка: `• текст` и (по умолчанию) в итог. */
  note(m: Message, toSummary = true): void {
    if (toSummary) this.summary.notes.push(m)
    this.out.msg('info', message('tech.note', { text: m }))
  }

  /** Ошибка, из-за которой прогон не завершился. */
  fail(m: Message): void {
    this.summary.error = m
    this.out.msg('err', m, 'err')
  }

  /** Копии файлов сделаны под меткой прогона: метка — в итог, строка с командой отката — в журнал. */
  backedUp(stamp: string, files: readonly BackupFile[]): void {
    this.summary.backup = stamp
    this.say('tech.backup', { stamp, files: restoreArgs(files) }, 'ok')
  }

  /** Что прочитано: месяц Consum, сколько плавок, блоков и строк. */
  overview(ws: Workspace): void {
    const { probe, sarjele, items, consum } = ws
    const closedHeats = [...probe.heats.values()].filter((s) => s.closed).length
    this.summary.period = consum.period.label
    this.summary.counts = { heats: probe.heats.size, closedHeats, blocks: sarjele.blocks.length, rows: items.length }
    if (consum.period.label) this.say('tech.period', { period: consum.period.label })
    this.say('tech.overview', { heats: probe.heats.size, closed: closedHeats, blocks: sarjele.blocks.length, rows: items.length })
    this.line()
  }

  /** План: технический текст и итог (блоки, ID, плавки, нехватка, пропуски). */
  plan(ws: Workspace, result: PlanResult): void {
    const d = digest(ws, result)
    this.printPlan(result, d)
    const s = this.summary
    s.unconfigured = d.unmapped
    s.sheets = d.newSheets
    s.ids = d.acts.map((a) => ({ id: a.res.id, project: a.it.project ?? '', element: a.it.name, action: idAction(a) }))
    s.blocks = result.plan.map((p) => {
      const real = p.lines.filter(isRealLine)
      return {
        project: p.project ?? '',
        element: p.element,
        mode: p.mode,
        kg: real.reduce((a, l) => a + l.kg, 0),
        heats: [...new Set(real.map((l) => String(l.sarja)))],
        missingKg: p.lines.filter((l) => !isRealLine(l)).reduce((a, l) => a + l.kg, 0),
      }
    })
    s.closed = [...result.toClose]
    s.reopened = [...result.toReopen]
    s.skipped = result.skippedItems.map((x) => ({ project: x.project, element: x.name, reason: x.why }))
    s.shortages = d.shortages
    s.oldHeats = d.oldHeats.map(({ dia, form, heats }) => ({ dia, form, heats }))
    for (const heat of result.reopened) s.warnings.push(message('warn.manualReopen', { heat }))
  }

  /** Технический текст плана. */
  private printPlan(result: PlanResult, d: PlanDigest): void {
    const { plan, skippedItems, toClose, toReopen, skippedOld, allocator } = result
    if (d.unmapped.length) this.say('tech.unmapped', { projects: quoted(d.unmapped) }, 'warn')
    if (d.newSheets.length) this.say('tech.newSheets', { sheets: quoted(d.newSheets) })
    if (d.acts.length) {
      this.line()
      this.say('tech.idsTitle')
      for (const a of d.acts) this.say('tech.idLine', { id: (a.res.id || '').padEnd(8), project: a.it.project ?? '', element: a.it.name, action: describeAction(a) })
    }
    if (skippedItems.length) {
      this.line()
      this.say('tech.skippedTitle', undefined, 'warn')
      for (const x of skippedItems) this.say('tech.skippedLine', { project: x.project ?? '', element: x.name, why: x.why })
    }
    if (plan.length) this.line()
    for (const p of plan) {
      this.say('tech.block', { project: p.project ?? '', element: p.element, buc: String(p.buc), mode: MODE_LABEL[p.mode] }, 'plan')
      for (const l of p.lines) {
        this.say('tech.blockLine', {
          model: String(l.model).padEnd(9),
          dia: String(l.dia).padEnd(3),
          form: l.form.padEnd(6),
          heat: isRealLine(l) ? String(l.sarja).padEnd(14) : message('tech.noStock'),
          name: String(l.name).padEnd(16),
          kg: ((p.recon && l.kg > 0 ? '+' : '') + l.kg).padStart(6),
          before: String(l.before),
        })
      }
    }
    this.line()
    this.say('tech.rule', { rule: message(`tech.rules.${allocator.rule}`) })
    if (allocator.rule === 'latest' && skippedOld.size) {
      this.say('tech.oldHeatsTitle', undefined, 'warn')
      for (const o of d.oldHeats) this.say('tech.oldHeatsLine', { key: o.key, heats: `${o.heats.slice(0, 6).join(', ')}${o.heats.length > 6 ? ' …' : ''}` })
    }
    this.say('tech.reopen', { heats: toReopen.size ? [...toReopen].join(', ') : '—' })
    this.say('tech.close', { heats: toClose.size ? [...toClose].join(', ') : '—' })
    if (d.shortages.length) {
      this.line()
      this.say('tech.shortageTitle', undefined, 'err')
      for (const e of d.shortages) {
        this.say('tech.shortageLine', { key: `Ø${e.dia} ${e.form}`, kg: e.kg, elements: e.elements.join(', '), free: e.free, closed: e.closedLeft > 0 ? message('tech.shortageClosed', { kg: e.closedLeft }) : '' })
      }
      this.say('tech.shortageHint')
    }
  }
}
