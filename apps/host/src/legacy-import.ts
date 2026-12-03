import { existsSync } from 'node:fs'

import { type Candidate, findCandidate } from '@kurumi/connections/candidates'
import type { Credential } from '@kurumi/connections/model'
import {
  ConnectionStore,
  addConnection,
  exclusive,
  findConnection,
  listConnections,
} from '@kurumi/connections/store'
import { CliRouteTaken, addAssignment, listAssignments } from '@kurumi/instance/assignment'
import { listChannels } from '@kurumi/instance/store'
import { Effect } from 'effect'

import { accountTaken, credentialOf, verifiedAccount } from './candidate-input.ts'
import type { CliDeps } from './cli-types.ts'
import { withStore } from './connection-store.ts'
import type { KurumiHome } from './home.ts'
import { withInstanceDb } from './instances.ts'
import { type LegacyRecord, readLegacyLedger } from './legacy-ledger.ts'
import { instanceDbPath, instanceNames } from './paths.ts'
import { UserError } from './user-error.ts'

const candidateNameOf = { model: 'anthropic', github: 'github', slack: 'slack-app' } as const

const candidateOf = (record: LegacyRecord): Candidate => {
  const candidate = findCandidate(candidateNameOf[record.kind])
  if (!candidate) throw new Error(`no candidate for ${record.kind}`)
  return candidate
}

type Pointer = { readonly instance: string; readonly agent: string; readonly id: string }

/** Instance の DB が指している Connection の id。Assignment（CLI の Route を足す対象）と Channel の app */
const pointersOf = async (home: KurumiHome) => {
  const assigned: Pointer[] = []
  const channels: Pointer[] = []
  for (const instance of instanceNames(home.path)) {
    if (!existsSync(instanceDbPath(home.path, instance))) continue
    for (const a of await withInstanceDb(home.path, instance, listAssignments))
      assigned.push({ instance, agent: a.agent, id: a.connectionId })
    for (const c of await withInstanceDb(home.path, instance, listChannels))
      channels.push({ instance, agent: c.agent, id: c.connectionId })
  }
  return { assigned, channels }
}

/**
 * 古い台帳のモデル・GitHub・Slack の app を、同じ id と名前の Connection にし、Assignment に CLI の Route を足す。
 * 値は鍵束から読まず、入力で受け直して提供元に確かめる。台帳と鍵束には書かない。段ごとに収束するので、何度流しても同じ。
 */
export const importLegacy = async (home: KurumiHome, deps: CliDeps): Promise<string[]> => {
  const ledger = readLegacyLedger(home.path)
  const { assigned: pointers, channels } = await pointersOf(home)
  const ids = new Set([...pointers, ...channels].map((p) => p.id))
  // 値を尋ねる順を台帳の順に決めるので、流すたびに同じ並びで尋ねる。
  const records = ledger.filter((r) => ids.has(r.id))

  const stored = await withStore(home, deps.places, 'create', listConnections)
  const byId = new Set(stored.map((c) => c.id))
  const missing = records.filter((r) => !byId.has(r.id))
  for (const r of missing)
    if (stored.some((c) => c.name === r.name))
      throw new UserError(`a connection named ${r.name} already exists`)

  const prompts = missing.flatMap((r) => candidateOf(r).fields.map((f) => `${r.name}: ${f.prompt}`))
  const lines = prompts.length === 0 ? [] : await deps.readValues(prompts)
  let offset = 0
  const verified: {
    record: LegacyRecord
    candidate: Candidate
    credential: Credential
    account: string | null
  }[] = []
  for (const record of missing) {
    const candidate = candidateOf(record)
    const credential: Credential = credentialOf(candidate, lines.slice(offset))
    offset += candidate.fields.length
    const account = await verifiedAccount(
      candidate.verify,
      candidate.destinations,
      credential,
      deps.fetch,
    )
    if (record.kind === 'slack' && account !== `${record.teamId}-${record.botId}`)
      throw new UserError(`the tokens entered for ${record.name} belong to a different Slack app`)
    verified.push({ record, candidate, credential, account })
  }

  const out: string[] = []
  await withStore(
    home,
    deps.places,
    'create',
    Effect.gen(function* () {
      const store = yield* ConnectionStore
      const run = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
        Effect.runPromise(effect.pipe(Effect.provideService(ConnectionStore, store)))
      // 保管の書き込みロックを持ったまま Instance の DB に書くので、Connection を消す命令と重ならない。
      yield* exclusive(async () => {
        for (const { record, candidate, credential, account } of verified) {
          const taken = accountTaken(candidate, account, await run(listConnections))
          if (taken) throw new UserError(`that Slack app is already registered as ${taken.name}`)
          await run(
            addConnection(
              {
                id: record.id,
                name: record.name,
                service: candidate.service,
                account,
                model: candidate.model,
                destinations: candidate.destinations,
                routes: candidate.routes,
                verify: candidate.verify,
              },
              credential,
            ).pipe(
              Effect.catchTag('NameTaken', () =>
                Effect.fail(new UserError(`a connection named ${record.name} already exists`)),
              ),
            ),
          )
          out.push(`imported ${record.name}`)
        }
        for (const instance of new Set(pointers.map((p) => p.instance))) {
          const rows = await withInstanceDb(home.path, instance, listAssignments)
          for (const p of pointers.filter((x) => x.instance === instance)) {
            const row = rows.find((r) => r.agent === p.agent && r.connectionId === p.id)
            if (row && row.cli.length > 0) continue
            const connection = await run(findConnection({ id: p.id }))
            const cli = connection?.routes.cli?.destinations ?? []
            await withInstanceDb(
              home.path,
              instance,
              addAssignment({
                agent: p.agent,
                connectionId: p.id,
                defaultDecision: row?.defaultDecision ?? 'allow',
                cli,
              }),
            ).catch((e: unknown) => {
              if (!(e instanceof CliRouteTaken)) throw e
              throw new UserError(
                `${e.host}:${e.port} is already routed to another connection for agent ${p.agent} of ${instance}`,
              )
            })
            out.push(`routed ${connection?.name ?? p.id} to agent ${p.agent} of ${instance}`)
          }
        }
      })
    }),
  )
  return out.length === 0 ? ['nothing to import'] : out
}
