/**
 * Точка входа движка (`dist-engine/sync.mjs`). Главный процесс запускает его как Node (`ELECTRON_RUN_AS_NODE`),
 * параметры — см. `EngineOptions`; отмена прогона и разрешение начать запасной запуск — строками в stdin
 * (см. `Cancel`); разрешение движок подтверждает строкой `ENGINE_GO_ACK` в stdout.
 */
import { ENGINE_EXIT, ENGINE_GO_ACK } from '@/shared/protocol'
import { hostCommands } from './Cancel'
import { parseEngineOptions } from './EngineOptions'
import { consoleSink } from './RunReport'
import { SyncEngine } from './SyncEngine'

const now = new Date()
const options = parseEngineOptions(process.argv.slice(2), process.env, now)
/** Прогон закончился: запасной запуск, упавший до разрешения, разрешение уже не принимает. */
let over = false
const host = hostCommands(process.stdin, options.standby, () => {
  if (!over) console.log(ENGINE_GO_ACK)
})
new SyncEngine(options, consoleSink, now, host.signal, options.standby ? host.go : null)
  .run()
  .then(
    (code) => {
      process.exitCode = code
    },
    (e: unknown) => {
      console.error(e)
      process.exitCode = ENGINE_EXIT.error
    },
  )
  .finally(() => {
    // запасной запуск ждёт разрешения, читая stdin; прогон кончился (и неудачей до разрешения) — процесс завершается:
    // главный процесс увидит это и запустит движок как обычно, а не примет старую ошибку за итог подтверждённой печати
    over = true
    host.release()
  })
