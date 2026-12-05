import { readCredential } from '@kurumi/connections/store'
import { withStore } from '@kurumi/home/connection-store'
import { placesOf } from '@kurumi/home/home'

import { fakeWorktree } from '../cli-harness.ts'

const [path = '', id = '', userHome = '', connectionId = ''] = process.argv.slice(2)
const home = { path, id, owner: { kind: 'worktree', worktree: fakeWorktree } } as const
try {
  const credential = await withStore(home, placesOf(userHome), 'open', readCredential(connectionId))
  console.log(JSON.stringify({ credential }))
} catch (e) {
  const tag = typeof e === 'object' && e !== null && '_tag' in e ? e._tag : String(e)
  console.log(JSON.stringify({ error: tag }))
}
