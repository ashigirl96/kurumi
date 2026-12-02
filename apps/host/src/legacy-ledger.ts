import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

const LegacyRecord = z.discriminatedUnion('kind', [
  z.object({ id: z.string(), name: z.string(), kind: z.enum(['model', 'github']) }),
  z.object({
    id: z.string(),
    name: z.string(),
    kind: z.literal('slack'),
    teamId: z.string(),
    botId: z.string(),
  }),
])
export type LegacyRecord = z.infer<typeof LegacyRecord>

/** 古い台帳。`kurumi connection import` が写し元として読むだけで、書かない。無ければ空 */
export const readLegacyLedger = (home: string): LegacyRecord[] => {
  let text: string
  try {
    text = readFileSync(join(home, 'credentials.json'), 'utf8')
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []
    throw e
  }
  return z.object({ credentials: z.array(LegacyRecord) }).parse(JSON.parse(text)).credentials
}
