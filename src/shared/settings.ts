/**
 * Настройки приложения: строение, значения по умолчанию и разбор сохранённого файла.
 *
 * Хранит их главный процесс (`host/SettingsStore`) в `userData/state.json`; окно получает копию
 * без пароля сетевого диска и без ключа доступа к Google Drive. Каждое поле разбирается отдельно: одно испорченное поле не сбрасывает остальные.
 */

// ── Проверки данных извне (файл настроек, JSON) ─────────────────────────────

/** Простой объект (не `null` и не массив). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Строит проверку, которая принимает только перечисленные литеральные значения. */
export const isOneOf = <T extends string | number>(values: readonly T[]) =>
  (value: unknown): value is T => (values as readonly unknown[]).includes(value)

/** Строка `source[key]` или `fallback`. */
export const readString = (source: unknown, key: string, fallback: string): string =>
  isRecord(source) && typeof source[key] === 'string' ? (source[key] as string) : fallback

/** Логическое `source[key]` или `fallback`. */
export const readBoolean = (source: unknown, key: string, fallback: boolean): boolean =>
  isRecord(source) && typeof source[key] === 'boolean' ? (source[key] as boolean) : fallback

/** Конечное число `source[key]` или `fallback`. */
export const readNumber = (source: unknown, key: string, fallback: number): number =>
  isRecord(source) && typeof source[key] === 'number' && Number.isFinite(source[key]) ? (source[key] as number) : fallback

/** Массив из элементов, прошедших `guard` (остальные отбрасываются), или `fallback`, если массива нет. */
export function readArray<T>(source: unknown, key: string, guard: (value: unknown) => value is T, fallback: T[]): T[] {
  if (!isRecord(source) || !Array.isArray(source[key])) return fallback
  return (source[key] as unknown[]).filter(guard)
}

/** Проект: как он называется в Consum и на каком листе Sarjele живут его блоки. */
export interface ProjectSettings {
  /** Название, как в Consum. */
  name: string
  /** Другие написания того же проекта в Consum. */
  aliases: string[]
  /** Лист в Sarjele. */
  sheet: string
  /** Буквы ID элементов (пусто — подбираются по названию). */
  prefix: string
  /** Создать лист, если его нет. */
  create: boolean
  /** Обрабатывать ли проект. */
  enabled: boolean
  /** Лист закрыт замком от случайной правки (вкладка «Связи»). */
  locked: boolean
}

/** Языки интерфейса по порядку в выборе. */
export const LANGUAGES = ['en', 'ro', 'tj', 'ru'] as const
/** Язык интерфейса. */
export type Language = (typeof LANGUAGES)[number]
/**
 * Формат дат и чисел языка. Таджикского (`tg`) в Chromium нет — даты и числа как в русском (24 часа, пробел в тысячах).
 */
export const LOCALES: Record<Language, string> = { en: 'en-GB', ro: 'ro-RO', tj: 'ru-RU', ru: 'ru-RU' }

/** Тема окна. */
export const THEMES = ['system', 'light', 'dark'] as const
/** Тема окна: как в системе, светлая или тёмная. */
export type ThemePreference = (typeof THEMES)[number]

/** Где лежат таблицы. */
export const TARGETS = ['local', 'smb', 'googleDrive'] as const
/** Где лежат таблицы: на этом компьютере, на сетевом диске или в Google Drive. */
export type StorageTarget = (typeof TARGETS)[number]

/** С какой плавки брать металл. */
export const RULES = ['latest', 'oldest'] as const
/** Правило выбора плавки: с последней использованной или с самой старой незакрытой. */
export type HeatRule = (typeof RULES)[number]

/** Самый длинный интервал проверки и пауза после изменения, с. */
export const MAX_INTERVAL_SEC = 10
/** Самый короткий интервал проверки, с. */
export const MIN_INTERVAL_SEC = 2

/**
 * Рабочие места: цех (Consum → Sarjele и Probe), лаборатория (таблица коэффициентов) и контроль качества
 * (пока без обработки).
 */
export const WORKPLACES = ['atelier', 'laborator', 'calitate'] as const
/** Рабочее место: вкладки вверху «Главной», от него зависят «Хранилище», «Связи» и «Расширенные». */
export type Workplace = (typeof WORKPLACES)[number]

/** Рабочие места с одной таблицей (лаборатория, контроль качества): «Связей», Google Drive и правил цеха у них нет. */
export const DESKS = ['laborator', 'calitate'] as const
/** Рабочее место с одной таблицей. */
export type Desk = (typeof DESKS)[number]
/** Цех ли это: только у него «Связи», правила выбора плавки, режим записи и новые проекты из Consum. */
export const isAtelier = (workplace: Workplace): workplace is 'atelier' => workplace === 'atelier'
/** Есть ли у рабочего места вкладка «Связи» (проекты Consum и привязки элементов к блокам): только у цеха. */
export const hasLinks = (workplace: Workplace): boolean => isAtelier(workplace)
/** Рабочее место с одной таблицей или `null` (цех). */
export const deskOf = (workplace: Workplace): Desk | null => (isAtelier(workplace) ? null : workplace)

/** Где лежит таблица рабочего места с одной таблицей: Google Drive у неё нет. */
export const DESK_TARGETS = ['local', 'smb'] as const
/** Место хранения таблицы рабочего места с одной таблицей. */
export type DeskTarget = (typeof DESK_TARGETS)[number]

/** Вид файла в «Хранилище»: таблицы цеха и таблица рабочего места с одной таблицей (вид — его имя). */
export type FileKind = 'consum' | 'sarjele' | 'probe' | Desk
/** Таблицы цеха (набор `FileSet`). */
export type AtelierFileKind = Exclude<FileKind, Desk>

/** Обычные имена таблиц: имена в папке Google Drive по умолчанию, имя копии Probe для телефонов, примеры путей. */
export const DEFAULT_FILE_NAMES: Record<FileKind, string> = {
  consum: 'Consum otel.xlsx',
  sarjele: 'Sarjele din elemente.xlsx',
  probe: 'Probe otel.xlsx',
  laborator: 'Laborator.xlsx',
  calitate: 'Calitate.xlsx',
}

/** Маска пароля для окна: сам пароль окно получает только по нажатию на «глазок». */
export const PASSWORD_MASK = '••••••••'

/** Сетевой диск Windows (SMB). Пароль хранится зашифрованным (Keychain), в окно не отдаётся. */
export interface SmbSettings {
  host: string
  share: string
  /**
   * Без авторизации: подключение без имени и пароля, под текущей учётной записью системы. Учётная запись ниже
   * тогда не используется.
   */
  anonymous: boolean
  domain: string
  username: string
  password: string
}

/** Куда macOS подключает сетевые диски. */
export const MAC_VOLUMES = '/Volumes'

/** Сетевой путь общей папки в Windows: `\\\\сервер\\папка`; без папки — сам сервер (`\\\\сервер`). */
export const uncPath = (smb: Pick<SmbSettings, 'host' | 'share'>): string => `\\\\${smb.host}${smb.share ? `\\${smb.share}` : ''}`

/**
 * Google Drive: вошедший аккаунт, папка таблиц (ссылка или id; пусто — «Мой диск») и ключ доступа.
 * Ключ (refresh-токен) хранится зашифрованным, как пароль сетевого диска, и в окно не отдаётся.
 */
export interface GoogleDriveSettings {
  /** Почта вошедшего аккаунта; пусто — вход не выполнен. */
  account: string
  folder: string
  token: string
}

/**
 * «Звонок» телефонов через Firebase Firestore (мост с телефонами, `host/PhoneBridge`): телефон после записи в копию
 * Probe обновляет документ канала, окно слушает его, и перенос идёт сразу, а не при проверке копии.
 */
export interface FirestoreSettings {
  enabled: boolean
  /** ID проекта Firebase. */
  projectId: string
  /** Ключ Web API проекта Firebase (не секрет: доступ задают правила Firestore). */
  apiKey: string
}

/**
 * Рабочее место с одной таблицей: своё место хранения (этот компьютер или сетевой диск — учётная запись
 * и расположение у сетевого диска общие с цехом) и таблица (`Laborator.xlsx`, `Calitate.xlsx`) — своя у каждого места.
 */
export interface DeskSettings {
  target: DeskTarget
  files: Record<DeskTarget, string>
}

/**
 * Рапорты Betsy (`engine/betsy`): папка рапортов — пишется последний рапорт в ней — или (`manual`) рапорт,
 * выбранный вручную. Свои у каждого места хранения (на сетевом диске — путь в общей папке; у Google Drive —
 * путь на этом компьютере), общие у рабочих мест. У контроля качества (`BETSY_OUTPUTS`) папка — куда ложится
 * напечатанная из Betsy фиша: «Вручную» у него нет.
 */
export interface BetsySettings {
  /** Рапорт выбран вручную (иначе — последний в папке). */
  manual: boolean
  dirs: Record<StorageTarget, string>
  files: Record<StorageTarget, string>
}

/** Файлы одного места хранения (в Google Drive — имена файлов в папке). */
export interface FileSet {
  /** Consum (обычно один). */
  consums: string[]
  sarjele: string
  probe: string
}

/** Все настройки. */
export interface AppSettings {
  /** Воля пользователя: запущено ли слежение (переживает перезапуск). */
  running: boolean
  /** Записывать в файлы (иначе — пробный режим: только план). */
  write: boolean
  /** Последнее выбранное рабочее место. */
  workplace: Workplace
  language: Language
  theme: ThemePreference
  target: StorageTarget
  /** Файлы — свои у каждого места хранения; работает набор текущего. */
  files: Record<StorageTarget, FileSet>
  /** Замки на путях (и на папке Google Drive, копии Probe для телефонов и рапорте Betsy) от случайной правки. */
  locked: Record<FileKind | 'folder' | 'copy' | 'betsy', boolean>
  desks: Record<Desk, DeskSettings>
  betsy: BetsySettings
  /**
   * Подписи рабочих мест (инженер-координатор цеха, лаборант, контролёр качества): PNG с прозрачным фоном в папке данных
   * программы (`host/SignatureService`) или пусто — не выбрана.
   */
  signatures: Record<Workplace, string>
  /** Лист Probe; пусто — лист текущего года. */
  sheet: string
  smb: SmbSettings
  googleDrive: GoogleDriveSettings
  projects: ProjectSettings[]
  /** Интервал проверки Consum, с (2–10). */
  intervalSec: number
  /** Пауза после изменения Consum, с (редактор дописывает файл). */
  settleSec: number
  /** Сколько дней хранить бэкапы. */
  backupDays: number
  rule: HeatRule
  openAtLogin: boolean
  /** Новый проект из Consum подключается сам. */
  autoProjects: boolean
  /** Закрытие окна прячет программу в трей / строку меню. */
  trayMinimize: boolean
  /** Запуск без окна: программа сразу в трее / строке меню. */
  startMinimized: boolean
  /** Не писать в файлы, открытые в Excel / ONLYOFFICE / LibreOffice (запись откладывается). */
  guardOpenFiles: boolean
  /** Звуки записи из Betsy: начало, такт, пока идёт, конец (`app/runSounds`). */
  sounds: boolean
  /**
   * Мост с телефонами: телефоны пишут бирки в копию Probe в Google Drive (папка и имя файла — как у места хранения
   * Google Drive), программа переносит их в Probe (`host/PhoneBridge`). Только когда таблицы не в Google Drive.
   * Включён по умолчанию (переключатель — под замком в «Телефонах»).
   */
  bridge: boolean
  /** «Звонок» телефонов через Firestore (под замком в «Телефонах»). */
  firestore: FirestoreSettings
}

/** Значения по умолчанию. */
export const DEFAULT_SETTINGS: AppSettings = {
  running: false,
  write: false,
  workplace: 'atelier',
  language: 'en',
  theme: 'system',
  target: 'local',
  files: {
    local: { consums: [''], sarjele: '', probe: '' },
    smb: { consums: [''], sarjele: '', probe: '' },
    googleDrive: { consums: [''], sarjele: DEFAULT_FILE_NAMES.sarjele, probe: DEFAULT_FILE_NAMES.probe },
  },
  locked: { consum: false, sarjele: false, probe: false, laborator: false, calitate: false, folder: false, copy: false, betsy: false },
  desks: {
    laborator: { target: 'local', files: { local: '', smb: '' } },
    calitate: { target: 'local', files: { local: '', smb: '' } },
  },
  betsy: { manual: false, dirs: { local: '', smb: '', googleDrive: '' }, files: { local: '', smb: '', googleDrive: '' } },
  signatures: { atelier: '', laborator: '', calitate: '' },
  sheet: '',
  smb: { host: '', share: '', anonymous: false, domain: '', username: '', password: '' },
  googleDrive: { account: '', folder: '', token: '' },
  projects: [],
  intervalSec: 10,
  settleSec: 3,
  backupDays: 30,
  rule: 'latest',
  openAtLogin: false,
  autoProjects: true,
  trayMinimize: true,
  startMinimized: false,
  guardOpenFiles: true,
  sounds: true,
  bridge: true,
  firestore: { enabled: false, projectId: '', apiKey: '' },
}

/** Проект с пустыми полями по умолчанию. */
export const createProject = (name: string, sheet: string, locked = true): ProjectSettings => ({ name, aliases: [], sheet, prefix: '', create: true, enabled: true, locked })

/** Разбирает один проект из сохранённых данных. */
function parseProject(raw: unknown): ProjectSettings | null {
  if (!isRecord(raw)) return null
  const name = readString(raw, 'name', '')
  if (!name) return null
  return {
    name,
    aliases: readArray(raw, 'aliases', (x): x is string => typeof x === 'string', []),
    sheet: readString(raw, 'sheet', ''),
    prefix: readString(raw, 'prefix', ''),
    create: readBoolean(raw, 'create', true),
    enabled: readBoolean(raw, 'enabled', true),
    locked: readBoolean(raw, 'locked', true),
  }
}

/** Разбирает набор файлов (нет его — `fallback`). */
function parseFileSet(raw: unknown, fallback: FileSet = { consums: [''], sarjele: '', probe: '' }): FileSet {
  if (!isRecord(raw)) return { ...fallback, consums: [...fallback.consums] }
  const consums = readArray(raw, 'consums', (x): x is string => typeof x === 'string', [''])
  return { consums: consums.length ? consums : [''], sarjele: readString(raw, 'sarjele', ''), probe: readString(raw, 'probe', '') }
}

/** Файлы текущего места хранения. */
export const activeFiles = (s: AppSettings): FileSet => s.files[s.target]

/** Таблица рабочего места `desk` в его текущем месте хранения. */
export const deskFile = (s: AppSettings, desk: Desk): string => s.desks[desk].files[s.desks[desk].target]

/** Место хранения рабочего места: у лаборатории и контроля качества — своё. */
export function workplaceTarget(s: AppSettings, workplace: Workplace = s.workplace): StorageTarget {
  const desk = deskOf(workplace)
  return desk ? s.desks[desk].target : s.target
}

/** Рабочие места, у которых «Запись» пишет в рапорт Betsy; у остальных она пока не настроена. */
export const BETSY_WRITERS = ['laborator', 'calitate'] as const satisfies readonly Workplace[]
/**
 * Есть ли у рабочего места «Запись»: лаборатория пишет результат в строку 6 рапорта, контроль качества печатает
 * фишу из Betsy в директорию рапортов.
 */
export const canWriteBetsy = isOneOf(BETSY_WRITERS)

/** Рабочие места, у которых директория рапортов — куда ложится рапорт (печать из Betsy): «Вручную» у них нет. */
export const BETSY_OUTPUTS = ['calitate'] as const satisfies readonly Workplace[]
/** Директория рапортов рабочего места — куда ложится рапорт. */
export const isBetsyOutput = isOneOf(BETSY_OUTPUTS)

/** Платформы, где программа работает с окнами Betsy (печать фиши, просмотр Betsy): только Windows (UI Automation). */
const BETSY_UI_PLATFORMS: readonly string[] = ['win32']
/** Можно ли на этой платформе (`process.platform`) печатать из Betsy и следить за доской Betsy. */
export const canPrintBetsy = (platform: string): boolean => BETSY_UI_PLATFORMS.includes(platform)

/** Рабочие места без таблиц в «Хранилище»: контроль качества пока работает только с Betsy. */
export const TABLELESS = ['calitate'] as const satisfies readonly Workplace[]
/** Есть ли у рабочего места таблицы. */
export const hasTables = (workplace: Workplace): boolean => !isOneOf(TABLELESS)(workplace)
/** Рабочее место без таблиц: копировать и откатывать у него нечего. */
export type TablelessDesk = (typeof TABLELESS)[number]
/** Рабочее место с одной таблицей, у которого таблица есть (лаборатория). */
export type TableDesk = Exclude<Desk, TablelessDesk>
/** Есть ли у рабочего места с одной таблицей таблица. */
export const isTableDesk = (desk: Desk): desk is TableDesk => hasTables(desk)

/** Выбран ли рапорт вручную (у рабочих мест, куда рапорт ложится, — никогда). */
export const betsyManual = (s: AppSettings, workplace: Workplace = s.workplace): boolean => s.betsy.manual && !isBetsyOutput(workplace)

/** Рапорт Betsy или директория рапортов рабочего места (`betsyManual` — рапорт); пусто — не задано. */
export function betsySource(s: AppSettings, workplace: Workplace = s.workplace): string {
  const target = workplaceTarget(s, workplace)
  return betsyManual(s, workplace) ? s.betsy.files[target] : s.betsy.dirs[target]
}

/** Разбирает рапорты Betsy. */
function parseBetsy(raw: unknown): BetsySettings {
  const src = isRecord(raw) ? raw : {}
  const paths = (key: string) => Object.fromEntries(TARGETS.map((t) => [t, readString(src[key], t, '')])) as Record<StorageTarget, string>
  return { manual: readBoolean(src, 'manual', false), dirs: paths('dirs'), files: paths('files') }
}

/** Разбирает место хранения и таблицы рабочего места с одной таблицей. */
function parseDesk(raw: unknown, fallback: DeskSettings): DeskSettings {
  const src = isRecord(raw) ? raw : {}
  const files = isRecord(src.files) ? src.files : {}
  return {
    target: isOneOf(DESK_TARGETS)(src.target) ? src.target : fallback.target,
    files: { local: readString(files, 'local', ''), smb: readString(files, 'smb', '') },
  }
}

/** Разбирает сохранённые настройки поле за полем, подставляя значения по умолчанию. */
export function parseSettings(raw: unknown, defaults: AppSettings = DEFAULT_SETTINGS): AppSettings {
  const src = isRecord(raw) ? raw : {}
  const locked = isRecord(src.locked) ? src.locked : {}
  const smb = isRecord(src.smb) ? src.smb : {}
  const drive = isRecord(src.googleDrive) ? src.googleDrive : {}
  const firestore = isRecord(src.firestore) ? src.firestore : {}
  const desks = isRecord(src.desks) ? src.desks : {}
  const signatures = isRecord(src.signatures) ? src.signatures : {}
  // подпись лаборатории сначала хранилась в её настройках (`desks.laborator.signature`)
  const signature = (w: Workplace) => readString(signatures, w, isOneOf(DESKS)(w) ? readString(desks[w], 'signature', '') : '')
  const target = isOneOf(TARGETS)(src.target) ? src.target : defaults.target
  const files = isRecord(src.files) ? src.files : {}
  const parsed = { local: parseFileSet(files.local), smb: parseFileSet(files.smb), googleDrive: parseFileSet(files.googleDrive, defaults.files.googleDrive) }
  // прежние версии хранили один набор (consums + paths) — он относится к месту хранения, выбранному тогда
  if (!isRecord(src.files) && (Array.isArray(src.consums) || isRecord(src.paths))) {
    parsed[target] = parseFileSet({ consums: src.consums, ...(isRecord(src.paths) ? src.paths : {}) })
  }
  return {
    running: readBoolean(src, 'running', defaults.running),
    write: readBoolean(src, 'write', defaults.write),
    workplace: isOneOf(WORKPLACES)(src.workplace) ? src.workplace : defaults.workplace,
    language: isOneOf(LANGUAGES)(src.language) ? src.language : defaults.language,
    theme: isOneOf(THEMES)(src.theme) ? src.theme : defaults.theme,
    target,
    files: parsed,
    locked: {
      consum: readBoolean(locked, 'consum', defaults.locked.consum),
      sarjele: readBoolean(locked, 'sarjele', defaults.locked.sarjele),
      probe: readBoolean(locked, 'probe', defaults.locked.probe),
      laborator: readBoolean(locked, 'laborator', defaults.locked.laborator),
      calitate: readBoolean(locked, 'calitate', defaults.locked.calitate),
      folder: readBoolean(locked, 'folder', defaults.locked.folder),
      copy: readBoolean(locked, 'copy', defaults.locked.copy),
      betsy: readBoolean(locked, 'betsy', defaults.locked.betsy),
    },
    desks: {
      // первая версия хранила лабораторию отдельным полем `laborator`
      laborator: parseDesk(desks.laborator ?? src.laborator, defaults.desks.laborator),
      calitate: parseDesk(desks.calitate, defaults.desks.calitate),
    },
    betsy: parseBetsy(src.betsy),
    signatures: { atelier: signature('atelier'), laborator: signature('laborator'), calitate: signature('calitate') },
    sheet: readString(src, 'sheet', defaults.sheet),
    smb: {
      host: readString(smb, 'host', ''),
      share: readString(smb, 'share', ''),
      anonymous: readBoolean(smb, 'anonymous', false),
      domain: readString(smb, 'domain', ''),
      username: readString(smb, 'username', ''),
      password: readString(smb, 'password', ''),
    },
    googleDrive: {
      account: readString(drive, 'account', ''),
      folder: readString(drive, 'folder', ''),
      token: readString(drive, 'token', ''),
    },
    projects: (Array.isArray(src.projects) ? src.projects : []).map(parseProject).filter((p): p is ProjectSettings => p !== null),
    intervalSec: Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, readNumber(src, 'intervalSec', defaults.intervalSec))),
    settleSec: Math.min(MAX_INTERVAL_SEC, Math.max(0, readNumber(src, 'settleSec', defaults.settleSec))),
    backupDays: Math.max(1, readNumber(src, 'backupDays', defaults.backupDays)),
    rule: isOneOf(RULES)(src.rule) ? src.rule : defaults.rule,
    openAtLogin: readBoolean(src, 'openAtLogin', defaults.openAtLogin),
    autoProjects: readBoolean(src, 'autoProjects', defaults.autoProjects),
    trayMinimize: readBoolean(src, 'trayMinimize', defaults.trayMinimize),
    startMinimized: readBoolean(src, 'startMinimized', defaults.startMinimized),
    guardOpenFiles: readBoolean(src, 'guardOpenFiles', defaults.guardOpenFiles),
    sounds: readBoolean(src, 'sounds', defaults.sounds),
    bridge: readBoolean(src, 'bridge', defaults.bridge),
    firestore: {
      enabled: readBoolean(firestore, 'enabled', defaults.firestore.enabled),
      projectId: readString(firestore, 'projectId', defaults.firestore.projectId).trim(),
      apiKey: readString(firestore, 'apiKey', defaults.firestore.apiKey).trim(),
    },
  }
}

/** Частичное изменение настроек из окна: вложенные объекты сливаются, массивы заменяются целиком. */
export type SettingsPatch = { [K in keyof AppSettings]?: AppSettings[K] extends unknown[] ? AppSettings[K] : AppSettings[K] extends object ? Partial<AppSettings[K]> : AppSettings[K] }

/** Сливает изменение с настройками (вложенные объекты — по полям). */
export function mergeSettings(base: AppSettings, patch: SettingsPatch): AppSettings {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    const cur = (base as unknown as Record<string, unknown>)[k]
    out[k] = isRecord(v) && isRecord(cur) ? { ...cur, ...v } : v
  }
  return out as unknown as AppSettings
}
