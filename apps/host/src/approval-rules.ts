import { ConnectionStore, findConnection } from '@kurumi/connections/store'
import { type PendingApproval, shapeOf } from '@kurumi/credential-gateway/request'
import { addRule } from '@kurumi/settings/judge'
import { type Proposal, proposeRules } from '@kurumi/settings/propose'
import { SettingsDb } from '@kurumi/settings/store'
import type { RuleCandidate, RuleOffer } from '@kurumi/slack-channel/approval'
import { Effect } from 'effect'

const propose = (p: PendingApproval) =>
  proposeRules(p.turn.agent, p.connection.id, shapeOf(p.request))

const blockedBy = (p: Extract<Proposal, { kind: 'blocked' }>) =>
  p.rule
    ? `Rule ${p.rule.id}（${p.rule.decision} ${p.rule.method} ${p.rule.host ?? '全部の宛先'} ${p.rule.path}）`
    : 'この要求の形を Rule に書けません'

/** 承認から Rule を確定する Host 側の処理。Slack から書くのは `rules` の 1 行だけで、中身は Host が作った候補から選ぶ */
export const makeApprovalRules = (deps: {
  readonly settingsDb: typeof SettingsDb.Service
  readonly connectionStore: typeof ConnectionStore.Service
}) => {
  const run = <A, E>(e: Effect.Effect<A, E, SettingsDb | ConnectionStore>) =>
    e.pipe(
      Effect.provideService(SettingsDb, deps.settingsDb),
      Effect.provideService(ConnectionStore, deps.connectionStore),
    )
  return {
    offer: (p: PendingApproval): Effect.Effect<RuleOffer, unknown> =>
      run(
        Effect.gen(function* () {
          const proposal = yield* propose(p)
          if (proposal.kind === 'unassigned') return { kind: 'none' as const }
          if (proposal.kind === 'blocked')
            return { kind: 'blocked' as const, by: blockedBy(proposal) }
          const connection = yield* findConnection({ id: p.connection.id })
          const { host, port } = p.request.destination
          return {
            kind: 'candidates' as const,
            candidates: proposal.candidates,
            cli:
              connection?.routes.cli?.destinations.some(
                (d) => d.host === host && d.port === port,
              ) ?? false,
          }
        }),
      ),
    /** 候補が今の Rule でも通るときだけ足す。足したら true */
    add: (p: PendingApproval, candidate: RuleCandidate): Effect.Effect<boolean, unknown> =>
      run(
        Effect.gen(function* () {
          const proposal = yield* propose(p)
          const still =
            proposal.kind === 'candidates' &&
            proposal.candidates.some(
              (c) =>
                c.host === candidate.host &&
                c.method === candidate.method &&
                c.path === candidate.path &&
                c.rpcMethod === candidate.rpcMethod &&
                c.tool === candidate.tool,
            )
          if (!still) return false
          yield* addRule({
            agent: p.turn.agent,
            connectionId: p.connection.id,
            ...candidate,
            decision: 'allow',
            source: 'approval',
          })
          return true
        }),
      ),
  }
}
