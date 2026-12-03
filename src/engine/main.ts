/**
 * Точка входа движка (`dist-engine/sync.mjs`). Главный процесс запускает его как Node (`ELECTRON_RUN_AS_NODE`),
 * параметры — см. `EngineOptions`; отмена прогона — строкой в stdin (см. `Cancel`).
 */
import { ENGINE_EXIT } from '@/shared/protocol'
import { cancelSignal } from './Cancel'
import { parseEngineOptions } from './EngineOptions'
import { consoleSink } from './RunReport'
import { SyncEngine } from './SyncEngine'

const now = new Date()
new SyncEngine(parseEngineOptions(process.argv.slice(2), process.env, now), consoleSink, now, cancelSignal(process.stdin)).run().then(
  (code) => {
    process.exitCode = code
  },
  (e: unknown) => {
    console.error(e)
    process.exitCode = ENGINE_EXIT.error
  },
)
