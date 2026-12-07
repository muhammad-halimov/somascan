/**
 * Журнал на главной: события программы одной строкой и карточки прогонов.
 *
 * Карточка прогона — что запустило, по какому файлу, итог (записано / только план / прочитано / изменений нет /
 * отложено / отменено / ошибка) и разделы итога (`RunBody`). «Подробно» — технический вывод движка (он же в `log.txt`).
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyIcon, TerminalIcon, TrashIcon } from '@/components/icons/Icons'
import { Button } from '@/components/ui/Button'
import { FormSection, StatusBadge, type StatusTone } from '@/components/ui/Layout'
import { useLocale, useMessages } from '@/app/i18n'
import { journalStore, runStore, useStore } from '@/app/state'
import { runHeadline, triggerMessage } from '@/shared/messages'
import type { JournalEntry, JournalEvent, JournalRun, RunOutcome } from '@/shared/protocol'
import { Line, RunBody } from './RunBody'

/** Цвет итога прогона. */
const OUTCOME_TONE: Record<RunOutcome, StatusTone> = { running: 'info', wrote: 'success', planned: 'info', read: 'success', nothing: 'neutral', deferred: 'attention', cancelled: 'attention', failed: 'danger' }

/** Журнал: записи по порядку, прокручивается вниз сам, пока пользователь не прокрутил вверх. */
export function Journal() {
  const { t } = useTranslation('run')
  const format = useMessages()
  const { time } = useLocale()
  const entries = useStore(journalStore)
  // слежение идёт — пустой журнал не зовёт нажать «Старт»
  const watching = useStore(runStore).status === 'watching'
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const last = entries.at(-1)
  const lastKey = `${entries.length}:${last?.id}:${last?.kind === 'run' ? last.outcome : ''}`
  useLayoutEffect(() => {
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lastKey])

  /** Журнал текстом (на языке окна) — для «Копировать». */
  const copy = () => {
    const text = entries.map((e) => {
      const head = `${time(e.t)} ${e.kind === 'event' ? format(e.msg) : `${format(runHeadline(e))}${e.file ? ` · ${e.file}` : ''}`}`
      return e.kind === 'run' && e.lines.length ? [head, ...e.lines.map((l) => `    ${l.msg ? format(l.msg) : l.text}`)].join('\n') : head
    })
    void navigator.clipboard.writeText(text.join('\n'))
  }

  return (
    <FormSection
      title={t('journal.title')}
      icon={<TerminalIcon />}
      action={
        <div className="journal-actions">
          <Button icon={<CopyIcon />} onClick={copy}>
            {t('journal.copy')}
          </Button>
          <Button icon={<TrashIcon />} onClick={() => journalStore.clear()}>
            {t('journal.clear')}
          </Button>
        </div>
      }
    >
      <div
        className="journal"
        data-selectable="true"
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {entries.length === 0 && <div className="journal-empty">{t(watching ? 'journal.emptyWatching' : 'journal.empty')}</div>}
        {entries.map((e: JournalEntry) => (e.kind === 'event' ? <EventRow key={e.id} event={e} /> : <RunCard key={e.id} run={e} />))}
      </div>
    </FormSection>
  )
}

/** Событие одной строкой. */
function EventRow({ event }: { event: JournalEvent }) {
  const format = useMessages()
  const { time } = useLocale()
  return (
    <div className={`journal-event is-${event.level}`}>
      <span className="journal-time">{time(event.t)}</span>
      <span>{format(event.msg)}</span>
    </div>
  )
}

/** Карточка прогона. */
function RunCard({ run }: { run: JournalRun }) {
  const { t } = useTranslation('run')
  const format = useMessages()
  const { time } = useLocale()
  const [details, setDetails] = useState(false)
  const s = run.summary
  return (
    <article className={`run-card is-${run.outcome}`}>
      <header className="run-head">
        <span className="journal-time">{time(run.t)}</span>
        {/* одной строкой: длинное имя файла сокращается многоточием (целиком — в подсказке) */}
        <span className="run-title">
          <span className="run-name">{format(triggerMessage(run.trigger))}</span>
          {run.file && (
            <span className="run-file" title={run.file}>
              {run.file}
            </span>
          )}
          <span className="run-mode">{run.apply ? t('journal.modeWrite') : t('journal.modeDry')}</span>
        </span>
        <StatusBadge tone={OUTCOME_TONE[run.outcome]}>{t(`journal.outcome.${run.outcome}`)}</StatusBadge>
      </header>
      {s && <RunBody run={run} s={s} />}
      {!s && run.outcome === 'failed' && <Line tone="err">{t('journal.crashed')}</Line>}
      {!s && run.outcome === 'cancelled' && <Line tone="warn">{t('journal.cancelled')}</Line>}
      {run.lines.length > 0 && (
        <>
          <button type="button" className="run-more" aria-expanded={details} onClick={() => setDetails(!details)}>
            {details ? t('journal.hideDetails') : t('journal.details')}
          </button>
          {details && (
            <div className="run-tech">
              {run.lines.map((l, i) => (
                <div key={i} className={`tech-line is-${l.level}`}>
                  {l.msg ? format(l.msg) : l.text}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {run.outcome === 'running' && <Line>{t('journal.running')}</Line>}
    </article>
  )
}
