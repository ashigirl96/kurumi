import { type Sources, complete } from './completion.ts'
import { connectionNames } from './connection-store.ts'
import { readLedger } from './credentials/ledger.ts'
import { type Origin, type Places, detectEntry, homePathOf, openHome } from './home.ts'
import { instanceNames } from './paths.ts'

type Entry = { origin: Origin; places: Places; homeOverride: string | undefined }

const sourcesOf = ({ origin, places, homeOverride }: Entry): Sources => {
  try {
    const home = openHome(homePathOf(origin, places, homeOverride), origin, places, 'open').path
    const credentials = (() => {
      try {
        return readLedger(home).map(({ name, kind }) => ({ name, kind }))
      } catch {
        return []
      }
    })()
    return {
      instances: instanceNames(home),
      connections: [...connectionNames(home).values()],
      credentials,
    }
  } catch {
    return { instances: [], connections: [], credentials: [] }
  }
}

export const completeIn = (words: readonly string[], entry: Entry) =>
  complete(words, sourcesOf(entry))

if (import.meta.main) {
  try {
    const lines = completeIn(process.argv.slice(2), detectEntry())
    if (lines.length > 0) console.log(lines.join('\n'))
  } catch {}
}
