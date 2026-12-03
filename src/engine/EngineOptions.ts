/**
 * Параметры прогона движка: из командной строки и переменных окружения. Флаги — `ENGINE_FLAG`, переменные
 * окружения — `ENGINE_ENV` (`shared/protocol`): их задаёт главный процесс (`host/EngineRunner`, `host/SyncService`).
 *
 *   sync.mjs [--apply] [--migrate] [--scan] [--create-sheets] <Consum.xlsx> <Sarjele.xlsx> <Probe.xlsx>
 *   sync.mjs --restore [метка] <Sarjele.xlsx> <Probe.xlsx> [Consum.xlsx…]
 *   sync.mjs --restore [метка] --laborator <таблица>   (откат таблицы лаборатории; у контроля качества таблиц нет)
 *   sync.mjs --bridge [--apply] <копия Probe.xlsx> <Probe.xlsx>   (бирки с телефонов, см. `ProbeBridge`)
 *   sync.mjs --laborator --migrate [--apply] <Laborator.xlsx>     (миграция таблицы лаборатории, см. `laborator/`)
 *   sync.mjs --laborator --read <Laborator.xlsx>                  (последняя запись таблицы лаборатории — в журнал)
 *   sync.mjs --laborator --betsy <Laborator.xlsx> <рапорт.docx>   (результат лаборатории — в рапорт Betsy, см. `betsy/`)
 *   sync.mjs --calitate --print [--apply] <директория рапортов>   (печать фиши из Betsy, см. `betsy/print/`)
 *
 * Окружение:
 *   PROJECTS_CFG      проекты программы (JSON: name, aliases, sheet, prefix, enabled, create)
 *   AUTO_PROJECTS     «0» — не подключать новые проекты из Consum сами
 *   ACTIVE_SOURCES    имена Consum из «Хранилища» (JSON) — по ним ID переходят между месяцами
 *   PROBE_SHEETS      листы Probe через запятую (по умолчанию — текущий год, в январе — и прошлый)
 *   RULE              latest | oldest — с какой плавки брать металл (иначе — как в настройках по умолчанию)
 *   BACKUP_DAYS       сколько дней хранить бэкапы (не число — как в настройках по умолчанию)
 *   LINKS             путь к links.json (ручные привязки)
 *   JSON_OUT          куда записать итог в JSON
 *   GUARD_OPEN_FILES  «0» — писать и в файлы, открытые в редакторе
 *   SIGNATURE         подпись рабочего места (PNG): лаборанта — для чтения таблицы лаборатории и записи в рапорт
 *                     Betsy, контролёра — для фиши из Betsy
 *   SIGNATURE_ATELIER подпись цеха (PNG) — в строки «Sef atelier carcase armatura» фиши из Betsy
 */
import path from 'node:path'
import { isBackupStamp } from '@/shared/backups'
import { ENGINE_ENV, ENGINE_FLAG } from '@/shared/protocol'
import { DEFAULT_SETTINGS, DESKS, isOneOf, isRecord, RULES, type Desk, type HeatRule } from '@/shared/settings'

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
  /** Цех (`--migrate`): только привязать существующие блоки, новых не создавать. */
  migrateOnly: boolean
  /** Лаборатория (`--laborator --migrate`): миграция таблицы запрошена. */
  migrateTable: boolean
  consum: string
  sarjele: string
  probe: string
  /** Для отката: метка и Consum. */
  restore: { stamp: string | null; consums: string[] } | null
  /** Для моста с телефонами: скачанная копия Probe с Google Drive. */
  copy: string
  /** Таблица рабочего места с одной таблицей (миграция и чтение таблицы лаборатории, откат) или `null` — таблицы цеха. */
  desk: DeskTable | null
  /** Подпись рабочего места (PNG: лаборанта, контролёра) или пусто. */
  signature: string
  /** Подпись цеха (PNG) для фиши из Betsy или пусто. */
  atelierSignature: string
  /** Запись в рапорт Betsy: сам рапорт; иначе пусто. */
  betsyReport: string
  /** Печать фиши из Betsy: директория рапортов; иначе пусто. */
  betsyDir: string
  projects: EngineProject[]
  autoProjects: boolean
  /** Имена активных Consum или `null` (не задано). */
  activeSources: Set<string> | null
  /** Листы Probe и задан ли их список явно. */
  probeSheets: string[]
  probeSheetsExplicit: boolean
  year: number
  /** Дата прогона: от неё считается год дат блоков Sarjele, записанных без года. */
  today: Date
  rule: HeatRule
  backupDays: number
  linksFile: string
  jsonOut: string | null
  guardOpenFiles: boolean
}

/** Значение переменной окружения «выключено» (`AUTO_PROJECTS`, `GUARD_OPEN_FILES`). */
const OFF = '0'

/** links.json по умолчанию (в текущей папке). */
const DEFAULT_LINKS = 'links.json'

/** Флаги — не пути. */
const FLAGS = new Set<string>(Object.values(ENGINE_FLAG))

/** Рабочее место с одной таблицей по флагу `--laborator` / `--calitate` или `null`. */
const deskFlag = (argv: readonly string[]): Desk | null => DESKS.find((d) => argv.includes(ENGINE_FLAG[d])) ?? null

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

/** Срок бэкапов: положительное число дней; иначе (пусто, не число) — как в настройках по умолчанию. */
function backupDays(raw: string | undefined): number {
  const days = Number(raw)
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_SETTINGS.backupDays
}

/** Параметры из `argv` (без node и скрипта) и окружения; `now` — дата прогона. */
export function parseEngineOptions(argv: readonly string[], env: NodeJS.ProcessEnv, now = new Date()): EngineOptions {
  const has = (flag: string) => argv.includes(flag)
  const year = now.getFullYear()
  const rule = env[ENGINE_ENV.rule]
  const base: EngineOptions = {
    command: 'sync',
    apply: has(ENGINE_FLAG.apply),
    migrateOnly: false,
    migrateTable: false,
    consum: '',
    sarjele: '',
    probe: '',
    restore: null,
    copy: '',
    desk: null,
    signature: env[ENGINE_ENV.signature] || '',
    atelierSignature: env[ENGINE_ENV.atelierSignature] || '',
    betsyReport: '',
    betsyDir: '',
    projects: parseProjects(env[ENGINE_ENV.projects]),
    autoProjects: env[ENGINE_ENV.autoProjects] !== OFF,
    activeSources: env[ENGINE_ENV.activeSources] ? new Set(json<string[]>(env[ENGINE_ENV.activeSources], [])) : null,
    probeSheets: (env[ENGINE_ENV.probeSheets] || String(year)).split(',').map((x) => x.trim()),
    probeSheetsExplicit: !!env[ENGINE_ENV.probeSheets],
    year,
    today: now,
    rule: isOneOf(RULES)(rule) ? rule : DEFAULT_SETTINGS.rule,
    backupDays: backupDays(env[ENGINE_ENV.backupDays]),
    linksFile: env[ENGINE_ENV.links] || DEFAULT_LINKS,
    jsonOut: env[ENGINE_ENV.jsonOut] || null,
    guardOpenFiles: env[ENGINE_ENV.guardOpenFiles] !== OFF,
  }
  const desk = deskFlag(argv)
  const paths = argv.filter((a) => !FLAGS.has(a))
  if (has(ENGINE_FLAG.restore)) {
    const pos = argv.filter((a) => !a.startsWith('--'))
    const stamp = isBackupStamp(pos[0] ?? '') ? pos.shift()! : null
    if (desk) return { ...base, command: 'restore', restore: { stamp, consums: [] }, desk: { kind: desk, file: pos[0] ?? '' } }
    const [sarjele = '', probe = '', ...consums] = pos
    return { ...base, command: 'restore', sarjele, probe, restore: { stamp, consums } }
  }
  if (has(ENGINE_FLAG.bridge)) {
    const [copy = '', probe = ''] = paths
    return { ...base, command: 'bridge', probe, copy }
  }
  if (desk) {
    const [file = '', report = ''] = paths
    if (has(ENGINE_FLAG.print)) return { ...base, command: 'betsy-print', desk: { kind: desk, file: '' }, betsyDir: file }
    if (has(ENGINE_FLAG.betsy)) return { ...base, command: 'betsy-write', desk: { kind: desk, file }, betsyReport: report }
    return { ...base, command: has(ENGINE_FLAG.read) ? 'lab-read' : 'lab-migrate', desk: { kind: desk, file }, migrateTable: has(ENGINE_FLAG.migrate) }
  }
  const [consum = '', sarjele = '', probe = ''] = paths
  const command: EngineCommand = has(ENGINE_FLAG.createSheets) ? 'create-sheets' : has(ENGINE_FLAG.scan) ? 'scan' : 'sync'
  return { ...base, command, consum, sarjele, probe, migrateOnly: has(ENGINE_FLAG.migrate) }
}

/** Имя Consum-файла — источник для реестра ID. */
export const sourceName = (options: EngineOptions): string => path.basename(options.consum || '')
