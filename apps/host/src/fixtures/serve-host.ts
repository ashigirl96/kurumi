import { readFileSync } from 'node:fs'

import { fakeSandbox } from '@kurumi/agent-runtime/testing/fake-sandbox'
import { Effect } from 'effect'

import type { Keychain } from '../credentials/keychain.ts'
import { exitOnFailure } from '../exit-codes.ts'
import { serve } from '../serve.ts'
import { startupHead } from '../startup.ts'

// Host の起動から受信、ターン、返事までを本物のまま動かし、鍵束、Sandbox、ゲートウェイだけを偽物にする。
const [config = '', instance = '', keychainFile = '', slackApiBase = '', script = 'reply'] =
  process.argv.slice(2)
const { origin, places, homePath } = JSON.parse(config)
const entries: Record<string, string> = JSON.parse(readFileSync(keychainFile, 'utf8'))
const never = () => Promise.reject(new Error('fixture keychains are read only'))
const keychain: Keychain = { get: async (id) => entries[id] ?? null, set: never, delete: never }

const program = Effect.gen(function* () {
  const { settings, values, home } = yield* startupHead({
    origin,
    places,
    homePath,
    instance,
    keychain,
  })
  yield* serve({
    home: home.path,
    instance,
    settings,
    values,
    sandbox: fakeSandbox(() => ({
      first: {
        steps: [
          ...(script === 'parked' ? [{ kind: 'park', name: 'hold' } as const] : []),
          { kind: 'say', text: '返事' },
        ],
      },
    })),
    credentialGateway: { register: () => Effect.void, revoke: () => Effect.void },
    slackApiBase,
    log: (entry) => console.log(JSON.stringify(entry)),
  })
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
