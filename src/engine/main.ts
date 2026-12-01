/**
 * Точка входа движка (`dist-engine/sync.mjs`). Главный процесс запускает его как Node (`ELECTRON_RUN_AS_NODE`),
 * параметры — см. `EngineOptions`; отмена прогона — строкой в stdin (см. `Cancel`).
 */
import { cancelSignal } from './Cancel'
import { parseEngineOptions } from './EngineOptions'
import { consoleSink } from './RunReport'
import { SyncEngine } from './SyncEngine'

new SyncEngine(parseEngineOptions(process.argv.slice(2), process.env), consoleSink, new Date(), cancelSignal(process.stdin)).run().then(
  (code) => {
    process.exitCode = code
  },
  (e: unknown) => {
    console.error(e)
    process.exitCode = 1
  },
)
