import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { type RequestShape, type RuleRow, decide, validateRule } from './judge.ts'
import { assignments, rules } from './schema.ts'
import { type I, SettingsDb } from './store.ts'

/** 承認から確定できる Rule の中身。agent と Connection は承認が決める。MCP の候補だけが道具を名指す */
export type RuleCandidate = {
  readonly host: string
  readonly method: string
  readonly path: string
  readonly rpcMethod?: string
  readonly tool?: string
}

export type Proposal =
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'candidates'; readonly candidates: readonly RuleCandidate[] }
  /** どの許可の Rule を足しても通らない。rule が無ければ、書ける Rule が無い */
  | { readonly kind: 'blocked'; readonly rule: RuleRow | undefined }

const idLike = /^(\d+|[0-9a-f]{7,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

type Shape = Omit<RuleCandidate, 'host'>

// 道具を名指さない許可の Rule は道具の呼び出しに当たらないので、MCP の候補は道具 1 つだけで、path も広げない
const mcpShapes = (shape: RequestShape, mcp: NonNullable<RequestShape['mcp']>): Shape[] =>
  mcp.method === 'tools/call' && mcp.tool !== undefined
    ? [{ method: shape.method, path: shape.path, rpcMethod: mcp.method, tool: mcp.tool }]
    : []

const candidateShapes = (shape: RequestShape): Shape[] => {
  if (shape.mcp) return mcpShapes(shape, shape.mcp)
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
  const host = hostOf(shape)
  const seen = new Set<string>()
  const candidates = candidateShapes(shape)
    .map((c) => ({ host, ...c }))
    .filter((c) => {
      const key = `${c.method} ${c.path}`
      if (seen.has(key) || validateRule(c) !== undefined) return false
      seen.add(key)
      const added: RuleRow = {
        id: Number.MAX_SAFE_INTEGER,
        agent: '',
        connectionId: '',
        ...c,
        rpcMethod: c.rpcMethod ?? null,
        tool: c.tool ?? null,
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

/** 承認の画面から戻った候補を、Host が今作り直した候補と照らす。どれか 1 つと全部の項目が一致するときだけ確定できる */
export const offers = (proposal: Proposal, candidate: RuleCandidate) =>
  proposal.kind === 'candidates' &&
  proposal.candidates.some(
    (c) =>
      c.host === candidate.host &&
      c.method === candidate.method &&
      c.path === candidate.path &&
      c.rpcMethod === candidate.rpcMethod &&
      c.tool === candidate.tool,
  )

export const proposeRules = (
  agent: string,
  connectionId: string,
  shape: RequestShape,
): I<Proposal> =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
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
