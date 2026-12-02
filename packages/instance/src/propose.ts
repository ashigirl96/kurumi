import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { type RequestShape, type RuleRow, decide, validateRule } from './judge.ts'
import { assignments, rules } from './schema.ts'
import { type I, InstanceDb } from './store.ts'

/** 承認から確定できる Rule の中身。agent と Connection は承認が決める */
export type Candidate = { readonly host: string; readonly method: string; readonly path: string }

export type Proposal =
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'candidates'; readonly candidates: readonly Candidate[] }
  /** どの許可の Rule を足しても通らない。rule が無ければ、書ける Rule が無い */
  | { readonly kind: 'blocked'; readonly rule: RuleRow | undefined }

const idLike = /^(\d+|[0-9a-f]{7,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

const narrowToWide = (shape: RequestShape): { method: string; path: string }[] => {
  const segments = shape.path === '/' ? [] : shape.path.slice(1).split('/')
  const generalized = `/${segments.map((s) => (idLike.test(s) ? '*' : s)).join('/')}`
  return [
    { method: shape.method, path: shape.path },
    { method: shape.method, path: generalized },
    { method: shape.method, path: '/**' },
  ]
}

const hostOf = (shape: RequestShape) =>
  shape.port === 443 ? shape.host : `${shape.host}:${shape.port}`

/** 今の Rule に足したとき、この要求が allow になる候補だけを、狭い順に返す。当たり方は `decide` と同じ */
export const proposeFrom = (
  assignment: { readonly defaultDecision: RuleRow['decision']; readonly rules: readonly RuleRow[] },
  shape: RequestShape,
): Proposal => {
  // 道具の名前を持たない Rule は、そのサーバーの全部の道具を許してしまう。MCP の候補は、Rule の材料を足すまで出さない
  if (shape.mcp) return { kind: 'blocked', rule: decide(assignment, shape).rule }
  const host = hostOf(shape)
  const seen = new Set<string>()
  const candidates = narrowToWide(shape)
    .map((c) => ({ host, ...c }))
    .filter((c) => {
      const key = `${c.method} ${c.path}`
      if (seen.has(key) || validateRule(c) !== undefined) return false
      seen.add(key)
      const added: RuleRow = {
        id: Number.MAX_SAFE_INTEGER,
        agent: '',
        connectionId: '',
        rpcMethod: null,
        tool: null,
        ...c,
        decision: 'allow',
        source: 'approval',
        createdAt: new Date(0),
      }
      return (
        decide({ ...assignment, rules: [...assignment.rules, added] }, shape).decision === 'allow'
      )
    })
  return candidates.length > 0
    ? { kind: 'candidates', candidates }
    : { kind: 'blocked', rule: decide(assignment, shape).rule }
}

export const proposeRules = (
  agent: string,
  connectionId: string,
  shape: RequestShape,
): I<Proposal> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const [row] = yield* db
      .select({ decision: assignments.defaultDecision })
      .from(assignments)
      .where(and(eq(assignments.agent, agent), eq(assignments.connectionId, connectionId)))
    if (row === undefined) return { kind: 'unassigned' as const }
    const found = yield* db
      .select()
      .from(rules)
      .where(and(eq(rules.agent, agent), eq(rules.connectionId, connectionId)))
    return proposeFrom({ defaultDecision: row.decision, rules: found }, shape)
  })
