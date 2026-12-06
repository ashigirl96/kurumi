import { connectionNames } from '@kurumi/home/connection-store'
import { type Origin, type Places, detectEntry, homePathOf, openHome } from '@kurumi/home/home'

import { type Sources, complete } from './completion.ts'

type Entry = { origin: Origin; places: Places; homeOverride: string | undefined }

const sourcesOf = ({ origin, places, homeOverride }: Entry): Sources => {
  try {
    const home = openHome(homePathOf(origin, places, homeOverride), origin, places, 'open').path
    return { connections: [...connectionNames(home).values()] }
  } catch {
    return { connections: [] }
  }
}

export const completeIn = (words: readonly string[], entry: Entry) =>
  complete(words, sourcesOf(entry))

export const main = () => {
  try {
    const lines = completeIn(process.argv.slice(2), detectEntry())
    if (lines.length > 0) console.log(lines.join('\n'))
  } catch {}
}

if (import.meta.main) main()
