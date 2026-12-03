/**
 * Метки бэкапов: время прогона («2026-10-19T14-02-11-123Z», `backupStamp`) или состояние перед откатом
 * («before-restore-2026-…»). Общие у движка (копии, откат `--restore <метка>`, список меток) и окна (подписи копий).
 */

/** Начало метки состояния перед откатом: «before-restore-<метка>». */
export const BEFORE_RESTORE = 'before-restore'

/** Метка прогона из времени: «2026-10-19T14-02-11-123Z» (годится для имени файла). */
export const backupStamp = (at: Date): string => at.toISOString().replace(/[:.]/g, '-')

/** Метка состояния перед откатом («before-restore-…»), а не времени прогона. */
export const isBeforeRestore = (stamp: string): boolean => stamp.startsWith(BEFORE_RESTORE)

/** Похожа ли строка на метку бэкапа: время прогона или состояние перед откатом. */
export const isBackupStamp = (value: string): boolean => /^\d{4}-/.test(value) || isBeforeRestore(value)

/** Метка бэкапа → время: «2026-10-19T14-02-11-123Z» → мс; не метка времени (`before-restore-…`) — `NaN`. */
export const stampTime = (stamp: string): number => Date.parse(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, 'T$1:$2:$3.$4Z'))
