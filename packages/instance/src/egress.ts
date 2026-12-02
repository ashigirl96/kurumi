import type { HostPort } from '@kurumi/connections/model'
import { Effect } from 'effect'

import type { I } from './store.ts'

/** Egress Policy の判断。今はいつも通す */
export const egress = (_agent: string, _to: HostPort): I<'allow' | 'deny'> =>
  Effect.succeed('allow' as const)
