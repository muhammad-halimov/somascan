/**
 * Параметры прогона движка: из командной строки и переменных окружения.
 *
 *   sync.mjs [--apply] [--migrate] [--scan] [--create-sheets] <Consum.xlsx> <Sarjele.xlsx> <Probe.xlsx>
 *   sync.mjs --restore [метка] <Sarjele.xlsx> <Probe.xlsx> [Consum.xlsx…]
 *   sync.mjs --bridge [--apply] <копия Probe.xlsx> <Probe.xlsx>   (бирки с телефонов, см. `ProbeBridge`)
 *   sync.mjs --laborator --migrate [--apply] <Laborator.xlsx>     (миграция таблицы лаборатории, см. `laborator/`)
 *   sync.mjs --laborator --read <Laborator.xlsx>                  (последняя запись таблицы лаборатории — в журнал)
 *   sync.mjs --laborator --betsy <Laborator.xlsx> <рапорт.docx>   (результат лаборатории — в рапорт Betsy, см. `betsy/`)
 *   sync.mjs --calitate --print [--apply] <директория рапортов>   (печать фиши из Betsy, см. `betsy/print/`)
 *   sync.mjs --restore [метка] --laborator <таблица>   (откат таблицы лаборатории; у контроля качества таблиц нет)
 *
 * Окружение задаёт главный процесс (`host/EngineRunner`):
 *   PROJECTS_CFG   проекты программы (JSON: name, aliases, sheet, prefix, enabled, create)
 *   AUTO_PROJECTS  «0» — не подключать новые проекты из Consum сами
 *   ACTIVE_SOURCES имена Consum из «Хранилища» (JSON) — по ним ID переходят между месяцами
 *   PROBE_SHEETS   листы Probe через запятую (по умолчанию — текущий год, в январе — и прошлый)
 *   RULE           latest | oldest — с какой плавки брать металл
 *   BACKUP_DAYS    сколько дней хранить бэкапы
 *   LINKS          путь к links.json (ручные привязки)
 *   JSON_OUT       куда записать итог в JSON
 *   GUARD_OPEN_FILES «0» — писать и в файлы, открытые в редакторе
 *   SIGNATURE      подпись лаборанта (PNG) — для чтения таблицы лаборатории и записи в рапорт Betsy
 */
import path from 'node:path'
import { DESKS, isRecord, type Desk, type HeatRule } from '@/shared/settings'

/** Проект в настройках движка. */
export interface EngineProject {
  name: string
  aliases: string[]
  sheet: string
  prefix: string
  enabled: boolean
  create: boolean
  /** Подключён движком сам (новый проект из Consum). */
  auto?: boolean
}

/** Что делает прогон. */
export type EngineCommand = 'sync' | 'scan' | 'create-sheets' | 'restore' | 'bridge' | 'lab-migrate' | 'lab-read' | 'betsy-write' | 'betsy-print'

/** Таблица рабочего места с одной таблицей (`--laborator <файл>`, `--calitate <файл>`). */
export interface DeskTable {
  kind: Desk
  file: string
}

/** Параметры прогона. */
export interface EngineOptions {
  command: EngineCommand
  /** Записывать в файлы (иначе только план). */
  apply: boolean
  /** Только привязать существующие блоки, новых не создавать. */
  migrateOnly: boolean
  consum: string
  sarjele: string
  probe: string
  /** Для отката: метка и Consum. */
  restore: { stamp: string | null; consums: string[] } | null
  /** Для моста с телефонами: скачанная копия Probe с Google Drive. */
  copy: string
  /** Таблица рабочего места с одной таблицей (миграция и чтение таблицы лаборатории, откат) или `null` — таблицы цеха. */
  desk: DeskTable | null
  /** Подпись лаборанта (PNG) или пусто. */
  signature: string
  /** Запись в рапорт Betsy — рапорт, печать фиши — директория рапортов; иначе пусто. */
  betsy: string
  projects: EngineProject[]
  autoProjects: boolean
  /** Имена активных Consum или `null` (не задано). */
  activeSources: Set<string> | null
  /** Листы Probe и задан ли их список явно. */
  probeSheets: string[]
  probeSheetsExplicit: boolean
  year: number
  rule: HeatRule
  backupDays: number
  linksFile: string
  jsonOut: string | null
  guardOpenFiles: boolean
}

/** Флаги, которые не являются путями. */
const FLAGS = new Set(['--apply', '--migrate', '--read', '--betsy', '--print', '--create-sheets', '--scan', '--bridge', ...DESKS.map((d) => `--${d}`)])

/** Рабочее место с одной таблицей по флагу `--laborator` / `--calitate` или `null`. */
const deskFlag = (argv: readonly string[]): Desk | null => DESKS.find((d) => argv.includes(`--${d}`)) ?? null

/** Разбирает проекты из PROJECTS_CFG. */
function parseProjects(raw: string | undefined): EngineProject[] {
  let list: unknown
  try {
    list = JSON.parse(raw || '[]')
  } catch {
    list = []
  }
  return (Array.isArray(list) ? list : []).filter(isRecord).map((p) => ({
    aliases: [],
    sheet: '',
    prefix: '',
    enabled: true,
    create: true,
    ...(p as Partial<EngineProject>),
    name: String(p.name ?? ''),
  }))
}

/** Разбирает JSON или возвращает `fallback`. */
function json<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** Параметры из `argv` (без node и скрипта) и окружения. */
export function parseEngineOptions(argv: readonly string[], env: NodeJS.ProcessEnv, now = new Date()): EngineOptions {
  const year = now.getFullYear()
  const probeSheets = (env.PROBE_SHEETS || String(year)).split(',').map((x) => x.trim())
  const base = {
    apply: argv.includes('--apply'),
    migrateOnly: argv.includes('--migrate'),
    projects: parseProjects(env.PROJECTS_CFG),
    autoProjects: env.AUTO_PROJECTS !== '0',
    activeSources: env.ACTIVE_SOURCES ? new Set(json<string[]>(env.ACTIVE_SOURCES, [])) : null,
    probeSheets,
    probeSheetsExplicit: !!env.PROBE_SHEETS,
    year,
    rule: (env.RULE === 'oldest' ? 'oldest' : 'latest') as HeatRule,
    backupDays: Number(env.BACKUP_DAYS || 30),
    linksFile: env.LINKS || 'links.json',
    jsonOut: env.JSON_OUT || null,
    guardOpenFiles: env.GUARD_OPEN_FILES !== '0',
    signature: env.SIGNATURE || '',
    betsy: '',
  }
  const desk = deskFlag(argv)
  if (argv.includes('--restore')) {
    const pos = argv.filter((a) => !a.startsWith('--'))
    const stamp = /^(\d{4}-|before-restore)/.test(pos[0] ?? '') ? pos.shift()! : null
    if (desk) return { ...base, command: 'restore', consum: '', sarjele: '', probe: '', restore: { stamp, consums: [] }, copy: '', desk: { kind: desk, file: pos[0] ?? '' } }
    const [sarjele = '', probe = '', ...consums] = pos
    return { ...base, command: 'restore', consum: '', sarjele, probe, restore: { stamp, consums }, copy: '', desk: null }
  }
  if (argv.includes('--bridge')) {
    const [copy = '', probe = ''] = argv.filter((a) => !FLAGS.has(a))
    return { ...base, command: 'bridge', consum: '', sarjele: '', probe, restore: null, copy, desk: null }
  }
  if (desk) {
    const [file = '', betsy = ''] = argv.filter((a) => !FLAGS.has(a))
    if (argv.includes('--print')) return { ...base, command: 'betsy-print', consum: '', sarjele: '', probe: '', restore: null, copy: '', desk: { kind: desk, file: '' }, betsy: file }
    if (argv.includes('--betsy')) return { ...base, command: 'betsy-write', consum: '', sarjele: '', probe: '', restore: null, copy: '', desk: { kind: desk, file }, betsy }
    const command: EngineCommand = argv.includes('--read') ? 'lab-read' : 'lab-migrate'
    return { ...base, command, consum: '', sarjele: '', probe: '', restore: null, copy: '', desk: { kind: desk, file } }
  }
  const [consum = '', sarjele = '', probe = ''] = argv.filter((a) => !FLAGS.has(a))
  const command: EngineCommand = argv.includes('--create-sheets') ? 'create-sheets' : argv.includes('--scan') ? 'scan' : 'sync'
  return { ...base, command, consum, sarjele, probe, restore: null, copy: '', desk: null }
}

/** Имя Consum-файла — источник для реестра ID. */
export const sourceName = (options: EngineOptions): string => path.basename(options.consum || '')
