/**
 * Данные вкладки «Хранилище» из главного процесса: проверка таблиц (`useFileChecks`), проверка рапорта Betsy
 * (`useBetsyCheck`) и подключение сетевого диска (`useShare`). Проверки идут при открытии вкладки и после правки
 * (с паузой, чтобы не проверять на каждую букву); ответ устаревшего запроса (поле успели поменять) отбрасывается.
 */
import { useEffect, useRef, useState } from 'react'
import { api } from '@/app/state'
import { message } from '@/shared/messages'
import type { CheckResult, ShareResult } from '@/shared/protocol'
import type { FileKind, SmbSettings } from '@/shared/settings'

/** Поле файла. */
export interface FileRow {
  /** Ключ проверки: место хранения, вид и номер Consum (`local:consum:0`). */
  id: string
  kind: FileKind
  file: string
  /** Номер Consum в списке. */
  index: number
}

/** Итог проверки: `busy` — идёт, `undefined` — не проверялось. */
export type FileCheck = CheckResult | 'busy' | undefined

/** Что задаёт поле рапортов Betsy: директорию рапортов, рапорт вручную или директорию, куда ложится фиша. */
export type BetsyKind = 'dir' | 'file' | 'output'

/** Пауза после правки пути перед проверкой, мс. */
const CHECK_DELAY_MS = 450

/** Пауза после правки сервера или общей папки перед проверкой подключения, мс. */
const SHARE_DELAY_MS = 600

/**
 * Проверяет файлы: при открытии вкладки и после правки пути (с паузой). Пустой путь — «Путь не указан»
 * (таблица обязательна); недоступные таблицы (`enabled: false` — сетевой диск не подключён) не проверяются.
 * @param extraKey Меняется, когда проверку нужно повторить (лист Probe, листы проектов, папка и вход Google).
 */
export function useFileChecks(rows: FileRow[], extraKey: string, enabled: boolean) {
  const [checks, setChecks] = useState<Record<string, FileCheck>>({})
  const timers = useRef<Record<string, number>>({})
  // номер последнего запроса каждой строки: ответ устаревшего (путь успели поменять) отбрасывается
  const requests = useRef<Record<string, number>>({})
  const next = (id: string) => (requests.current[id] = (requests.current[id] ?? 0) + 1)
  const run = async (r: FileRow) => {
    const request = next(r.id)
    setChecks((c) => ({ ...c, [r.id]: 'busy' }))
    const res = await api.check(r.kind, r.file)
    if (requests.current[r.id] === request) setChecks((c) => ({ ...c, [r.id]: res }))
  }
  // строки сравниваются по подписи: новый массив с теми же путями проверку не повторяет
  const sig = rows.map((r) => `${r.id}=${r.file}`).join('|')
  useEffect(() => {
    for (const r of rows) {
      window.clearTimeout(timers.current[r.id])
      next(r.id)
      if (!enabled) setChecks((c) => ({ ...c, [r.id]: undefined }))
      else if (!r.file) setChecks((c) => ({ ...c, [r.id]: { ok: false, msg: message('check.noPath') } }))
      else timers.current[r.id] = window.setTimeout(() => void run(r), CHECK_DELAY_MS)
    }
    const pending = timers.current
    return () => Object.values(pending).forEach((t) => window.clearTimeout(t))
  }, [sig, extraKey, enabled])
  return { checks, run }
}

/**
 * Проверка рапорта Betsy: при открытии вкладки и после правки пути или переключателя «Вручную» (с паузой). Пусто —
 * без итога (рапорт необязателен); недоступно (`enabled: false`) — не проверяется.
 */
export function useBetsyCheck(source: string, kind: BetsyKind, enabled: boolean) {
  const [check, setCheck] = useState<FileCheck>()
  const request = useRef(0)
  const run = async () => {
    const id = ++request.current
    setCheck('busy')
    const r = kind === 'output' ? await api.checkBetsyDir(source) : await api.checkBetsy(source, kind === 'file')
    if (id === request.current) setCheck(r)
  }
  // `run` берёт те же `source` и `kind`: зависимостей у эффекта больше нет
  useEffect(() => {
    ++request.current
    if (!enabled || !source) {
      setCheck(undefined)
      return
    }
    const timer = window.setTimeout(() => void run(), CHECK_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [source, kind, enabled])
  return { check, run }
}

/** Подключение сетевого диска на экране. */
export interface ShareState {
  /** Идёт проверка состояния. */
  checking: boolean
  /** Идёт подключение («Проверить подключение»). */
  mounting: boolean
  /** Итог последней проверки или подключения; `null` — ещё нет. */
  result: ShareResult | null
  connected: boolean
  /** «Проверить подключение»; `invalid` — почему подключаться не с чем (пустые обязательные поля). */
  mount: (invalid?: ShareResult['error']) => Promise<void>
}

/**
 * Подключение сетевого диска: состояние — при открытии и после правки сервера или общей папки (с паузой),
 * «Проверить подключение» подключает.
 * @param active Место хранения — сетевой диск (иначе состояние не проверяется).
 */
export function useShare(smb: SmbSettings, active: boolean): ShareState {
  const [checking, setChecking] = useState(false)
  const [mounting, setMounting] = useState(false)
  const [result, setResult] = useState<ShareResult | null>(null)
  const request = useRef(0)
  const failed = (error: unknown): ShareResult => ({ ok: false, error: message('error.other', { error: (error as Error).message }) })
  useEffect(() => {
    if (!active) return
    const id = ++request.current
    setResult(null)
    setChecking(true)
    const timer = window.setTimeout(() => {
      void api.smbStatus().catch(failed).then((r) => {
        if (id !== request.current) return
        setResult(r)
        setChecking(false)
      })
    }, SHARE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [smb.host, smb.share, active])
  const mount = async (invalid?: ShareResult['error']) => {
    const id = ++request.current
    setChecking(false)
    if (invalid) {
      setResult({ ok: false, error: invalid })
      return
    }
    setMounting(true)
    setResult(null)
    const r = await api.mountSmb().catch(failed)
    if (id === request.current) setResult(r)
    setMounting(false)
  }
  return { checking, mounting, result, connected: !!result?.ok, mount }
}
