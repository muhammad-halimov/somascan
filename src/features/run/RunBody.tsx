/**
 * Итог прогона в карточке журнала: строки-итоги (ошибка, отмена, откат, отложено, изменений нет, проверка после
 * записи, бэкап) и разделы — последняя запись таблицы лаборатории, печать фиши из Betsy (не пройденные проверки
 * и записанный в фишу результат лаборатории — своими разделами), бирки с телефонов, блоки Sarjele, ID, закраска
 * плавок в Probe, листы, нехватка стали, что требует внимания, предупреждения. Каждый раздел строится
 * своим компонентом; пустой раздел не показывается.
 */
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocale, useMessages } from '@/app/i18n'
import { stampTime } from '@/shared/backups'
import { LAB_TITLES } from '@/shared/laborator'
import { FISA_KIND_NAMES, isEmptySummary, type JournalRun, type RunSummary, type SummaryBetsyPrint, type SummaryBlock, type SummaryBridged, type SummaryFisaLab, type SummaryId, type SummaryLabEntry, type SummaryShortage, type SummarySkip } from '@/shared/protocol'

/** Сколько пунктов раздела показывать до «ещё N». */
const SHOWN = 5

/** Цвет раздела или строки-итога: удача, внимание, ошибка. */
type Tone = 'ok' | 'warn' | 'err'

/** Строка «изменений нет» по команде прогона. */
const NOTHING = {
  sync: 'journal.nothing',
  'create-sheets': 'journal.nothingSheets',
  restore: 'journal.nothingSheets',
  bridge: 'journal.nothingBridge',
  'lab-read': 'journal.nothingLabRead',
  'betsy-print': 'journal.nothingPrint',
} as const satisfies Record<RunSummary['command'], string>

/** Перечисление через запятую. */
const list = (xs: readonly string[]) => xs.join(', ')

/** Действие с ID, которое показывается в разделе ID: новый блок виден в разделе блоков Sarjele. */
type ShownId = SummaryId & { action: Exclude<SummaryId['action'], 'created'> }
/** Показывается ли действие с ID в разделе ID. */
const isShownId = (x: SummaryId): x is ShownId => x.action !== 'created'

/** Раздел карточки: заголовок и пункты (лишние — под «ещё N», `whole` — все сразу); пунктов нет — раздела нет. */
function Section({ title, tone, items, whole = false }: { title: string; tone?: Tone; items: ReactNode[]; whole?: boolean }) {
  const { t } = useTranslation('run')
  const [all, setAll] = useState(whole)
  if (!items.length) return null
  const shown = all ? items : items.slice(0, SHOWN)
  return (
    <div className={`run-section${tone ? ` is-${tone}` : ''}`}>
      <div className="run-section-title">{title}</div>
      <ul>
        {shown.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
      {items.length > SHOWN && !whole && (
        <button type="button" className="run-more" onClick={() => setAll(!all)}>
          {all ? t('journal.less') : t('journal.more', { n: items.length - SHOWN })}
        </button>
      )}
    </div>
  )
}

/**
 * Серии и штрихкоды (DoP) элементов фиши — свёрнуто: заголовок и «показать»; раскрыто — таблица в две ровные
 * колонки (числа одной ширины, по правому краю). Элементов нет — раздела нет.
 */
function BarcodesSection({ ids }: { ids: SummaryBetsyPrint['dops'] }) {
  const { t } = useTranslation('run')
  const [open, setOpen] = useState(false)
  if (!ids.length) return null
  return (
    <div className="run-section">
      <div className="run-section-title">
        {t('journal.printIds', { n: ids.length })}{' '}
        <button type="button" className="run-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('journal.less') : t('journal.showAll')}
        </button>
      </div>
      {open && (
        <table className="run-ids">
          <thead>
            <tr>
              <th>{t('journal.serie')}</th>
              <th>{t('journal.barcode')}</th>
            </tr>
          </thead>
          <tbody>
            {ids.map((d, i) => (
              <tr key={i}>
                <td>{d.serie ?? '—'}</td>
                <td>{d.dop}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

/** Раздел одной строкой: названия через запятую (плавки, листы, проекты); названий нет — раздела нет. */
function NamesSection({ title, tone, names }: { title: string; tone?: Tone; names: readonly string[] }) {
  return <Section title={title} tone={tone} items={names.length ? [list(names)] : []} />
}

/** Строка-итог без списка. */
export function Line({ tone, children }: { tone?: Tone; children: ReactNode }) {
  return <div className={`run-line${tone ? ` is-${tone}` : ''}`}>{children}</div>
}

/** Поле таблицы лаборатории — как в её шапке; пустое — прочерк. */
function LabField({ name, value }: { name: string; value: string | null }) {
  return (
    <>
      {name}: <b>{value ?? '—'}</b>
    </>
  )
}

/** Подпись лаборанта (имя файла) или что её нет. */
function LabSignature({ file }: { file: string | null }) {
  const { t } = useTranslation('run')
  return file ? t('journal.labSignature', { file }) : <span className="run-warn">{t('journal.labNoSignature')}</span>
}

/** Последняя запись таблицы лаборатории: прочность, бюллетень, дата и подпись лаборанта. */
function LabEntrySection({ lab }: { lab: SummaryLabEntry }) {
  const { t } = useTranslation('run')
  const items = [
    <LabField name={lab.column} value={lab.value} />,
    <LabField name={LAB_TITLES.bulletin} value={lab.bulletin} />,
    <LabField name={LAB_TITLES.date} value={lab.date} />,
    <LabSignature file={lab.signature} />,
  ]
  return <Section title={t('journal.labLatest', { row: lab.row })} items={items} />
}

/** Результат лаборатории в фише: строка элемента в таблице лаборатории и записанное в строку результата фиши. */
function FisaLabSection({ lab: b }: { lab: SummaryFisaLab }) {
  const { t } = useTranslation('run')
  const items = [
    <>
      {t('journal.printLabRow', { row: b.row, bulletin: b.bulletin })}
      {b.others > 0 && <span className="run-dim"> · {t('journal.printLabOthers', { n: b.others })}</span>}
    </>,
    <LabField name={b.column} value={b.value} />,
    <LabField name={LAB_TITLES.date} value={b.date} />,
    <LabSignature file={b.signature} />,
  ]
  return <Section title={t('journal.printLab', { row: b.reportRow })} items={items} />
}

/**
 * Печать фиши из Betsy: что выделено, тип и шаблон, пройденные проверки, фиша, подписи; штрихкоды, результат
 * лаборатории и не пройденные проверки — своими разделами.
 */
function PrintSections({ print: p }: { print: SummaryBetsyPrint }) {
  const { t } = useTranslation('run')
  const format = useMessages()
  const items = [
    // тип не определён — остановились на доске: отчёты Betsy не читались
    ...(p.kind
      ? [t('journal.printElement', { element: p.element || '—', serie: p.serie || '—', pcs: p.pcs, kind: FISA_KIND_NAMES[p.kind] }), t('journal.printTemplate', { template: p.template })]
      : [t('journal.printBoard', { pcs: p.pcs })]),
    // пройденные проверки — всегда, наравне с остальным (не пройденные — своим разделом ниже)
    t('journal.printPassed', { n: p.passed }),
    ...(p.file ? [t('journal.printFile', { file: p.file })] : []),
    // подписи технолога и цеха: у кого выбрана — её строки
    ...Object.entries(p.signed ?? {}).map(([signer, rows]) => t('journal.printSigned', { context: signer, rows: rows.join(', ') || '—' })),
  ]
  return (
    <>
      {/* пунктов немного — все сразу, ничего не прячется за «ещё» */}
      <Section title={t('journal.print')} items={items} whole />
      <BarcodesSection ids={p.dops} />
      {p.lab && <FisaLabSection lab={p.lab} />}
      <Section title={t('journal.printFailed', { n: p.failed.length })} tone="err" items={p.failed.map(format)} />
    </>
  )
}

/** Бирки с телефонов, перенесённые (или переносимые) в Probe: куда записана каждая. */
function BridgedSection({ bridged, done }: { bridged: SummaryBridged[]; done: boolean }) {
  const { t } = useTranslation('run')
  const items = bridged.map((b) => (
    <>
      <b>{b.heat || b.record}</b>
      {b.producer && <span className="run-dim"> · {b.producer}</span>} — {t('journal.bridgedRow', { sheet: b.sheet, row: b.row })}
      {b.item !== null && <>, {t('journal.bridgedItem', { item: b.item })}</>}
    </>
  ))
  return <Section title={done ? t('journal.bridgedDone', { n: items.length }) : t('journal.bridgedPlan', { n: items.length })} items={items} />
}

/** Блоки Sarjele: элемент, что с блоком, кг и плавки; блоки только с нехваткой стали — в разделе нехватки. */
function BlocksSection({ blocks, done }: { blocks: SummaryBlock[]; done: boolean }) {
  const { t } = useTranslation('run')
  const { kg } = useLocale()
  const items = blocks.filter((b) => b.heats.length > 0).map((b) => (
    <>
      <b>{b.element}</b>
      <span className="run-dim"> · {b.project}</span> — {t(`journal.block.${b.mode}`)}, {t(b.mode === 'update' && b.kg < 0 ? 'journal.kgLess' : 'journal.kg', { kg: kg(Math.abs(b.kg)) })}, {t('journal.heats', { list: list(b.heats) })}
      {b.missingKg > 0 && <span className="run-warn"> · {t('journal.missing', { kg: kg(b.missingKg) })}</span>}
    </>
  ))
  return <Section title={done ? t('journal.blocksDone', { n: items.length }) : t('journal.blocksPlan', { n: items.length })} items={items} />
}

/** ID элементов: привязан, переименован, перешёл к этому Consum, дописывается в Consum. */
function IdsSection({ ids, done }: { ids: SummaryId[]; done: boolean }) {
  const { t } = useTranslation('run')
  const items = ids.filter(isShownId).map((x) => (
    <>
      <b>{x.id}</b> {x.element} — {x.action === 'backfill' && done ? t('journal.id.backfillDone') : t(`journal.id.${x.action}`)}
    </>
  ))
  return <Section title={t('journal.ids')} items={items} />
}

/** Нехватка стали по Ø и форме: сколько нужно, кому, сколько свободно и сколько в закрытых плавках. */
function ShortagesSection({ shortages }: { shortages: SummaryShortage[] }) {
  const { t } = useTranslation('run')
  const { kg } = useLocale()
  const items = shortages.map((x) => (
    <>
      {t('journal.shortage', { dia: x.dia ?? '?', form: x.form, kg: kg(x.kg), elements: list(x.elements) })}
      <span className="run-dim">
        {' '}
        · {t('journal.free', { kg: kg(x.free) })}
        {x.closedLeft > 0 && <> · {t('journal.inClosed', { kg: kg(x.closedLeft) })}</>}
      </span>
    </>
  ))
  return <Section title={t('journal.shortages')} tone="warn" items={items.length ? [...items, <span className="run-dim">{t('journal.shortageHint')}</span>] : []} />
}

/** Пропущенные элементы: элемент, проект и причина. */
function SkippedSection({ skipped }: { skipped: SummarySkip[] }) {
  const { t } = useTranslation('run')
  const format = useMessages()
  const items = skipped.map((x) => (
    <>
      <b>{x.element}</b>
      {x.project && <span className="run-dim"> · {x.project}</span>} — {format(x.reason)}
    </>
  ))
  return <Section title={t('journal.skipped', { n: skipped.length })} tone="warn" items={items} />
}

/** Разделы итога прогона. */
export function RunBody({ run, s }: { run: JournalRun; s: RunSummary }) {
  const { t } = useTranslation('run')
  const format = useMessages()
  const { dateTime } = useLocale()
  const done = s.wrote
  const cancelled = run.outcome === 'cancelled'
  const nothing = !cancelled && run.outcome !== 'running' && isEmptySummary(s)
  return (
    <div className="run-body">
      {s.error && <Line tone="err">{format(s.error)}</Line>}
      {cancelled && <Line tone="warn">{t('journal.cancelled')}</Line>}
      {s.restored && <Line tone="ok">{t('journal.restored', { time: dateTime(stampTime(s.restored.stamp)) })}</Line>}
      {s.deferred.length > 0 && <Line tone="warn">{t('journal.deferred', { list: list(s.deferred.map((d) => d.file)) })}</Line>}
      {nothing && <Line>{t(NOTHING[s.command])}</Line>}
      {s.lab && <LabEntrySection lab={s.lab} />}
      {s.print && <PrintSections print={s.print} />}
      <BridgedSection bridged={s.bridged} done={done} />
      <BlocksSection blocks={s.blocks} done={done} />
      <IdsSection ids={s.ids} done={done} />
      <NamesSection title={done ? t('journal.closedDone') : t('journal.closedPlan')} names={s.closed} />
      <NamesSection title={done ? t('journal.reopenedDone') : t('journal.reopenedPlan')} names={s.reopened} />
      <NamesSection title={done ? t('journal.sheetsDone') : t('journal.sheetsPlan')} names={s.sheets} />
      <ShortagesSection shortages={s.shortages} />
      <SkippedSection skipped={s.skipped} />
      <NamesSection title={t('journal.unconfigured')} tone="warn" names={s.unconfigured} />
      <Section title={t('journal.oldHeats')} tone="warn" items={s.oldHeats.map((h) => t('journal.oldHeatsItem', { dia: h.dia, form: h.form, heats: list(h.heats) }))} />
      <Section title={t('journal.warnings')} tone="warn" items={s.warnings.map(format)} />
      <Section title={t('journal.notes')} items={s.notes.map(format)} />
      <Section title={t('journal.problems')} tone="err" items={s.problems.map(format)} />
      {s.verified === true && <Line tone="ok">{t('journal.verified')}</Line>}
      {s.backup && <Line>{t('journal.backup', { time: dateTime(stampTime(s.backup)) })}</Line>}
    </div>
  )
}
