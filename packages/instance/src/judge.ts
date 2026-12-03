import type { HostPort } from '@kurumi/connections/model'
import { and, asc, eq } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import { type decisions, type ruleSources, assignments, rules } from './schema.ts'
import { type I, InstanceDb } from './store.ts'

export type Decision = (typeof decisions)[number]
export type RuleRow = typeof rules.$inferSelect
export type NewRule = Pick<
  RuleRow,
  'agent' | 'connectionId' | 'host' | 'method' | 'path' | 'decision'
> & {
  readonly source: (typeof ruleSources)[number]
  readonly rpcMethod?: string | null
  readonly tool?: string | null
}

/** 判断の材料。Host が実際に送る要求から作る。クエリと本文は入らない */
export type RequestShape = HostPort & {
  readonly method: string
  /** 検査を通ったもので、送るものと同じ */
  readonly path: string
  readonly mcp?: {
    readonly method: string
    readonly tool?: string
    /** 確かめた後に、道具の定義が変わっていた（`tools/call` だけ） */
    readonly changed?: boolean
  }
}

/** rule が undefined なら、決め手は Default Decision */
export type Judgment =
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'decided'; readonly decision: Decision; readonly rule: RuleRow | undefined }

const parts = (s: string) => (s === '/' ? [] : s.slice(1).split('/'))

const decode = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/**
 * 型は '/' で区切る。'*' は空でない 1 区切り、末尾の '**' は残り全部（0 個以上）。
 * 区切りは % を復号してから比べる。送る path は変えないので、`%41` と `A` の違いで Rule を抜けられない。
 * 'loose' は拒否と承認の Rule 用で、上流が同じ資源として扱いうる違い（大文字小文字、区切りの `;` 以降、末尾の `/`）を無視し、'*' は空の区切りにも当たる。迷えば当たる側に倒す。
 */
export const matchPath = (
  pattern: string,
  path: string,
  mode: 'exact' | 'loose' = 'exact',
): boolean => {
  const loose = mode === 'loose'
  const want = parts(pattern).map((w) => (loose ? w.split(';')[0]!.toLowerCase() : w))
  const have = parts(path)
  if (loose && have.at(-1) === '') have.pop()
  const rest = want.at(-1) === '**'
  const fixed = rest ? want.slice(0, -1) : want
  if (rest ? have.length < fixed.length : have.length !== fixed.length) return false
  return fixed.every((w, i) => {
    const raw = loose ? have[i]!.split(';')[0]! : have[i]!
    const h = decode(raw)
    if (h === undefined) return loose
    return w === '*' ? loose || h !== '' : (loose ? h.toLowerCase() : h) === w
  })
}

const severity = { allow: 0, ask: 1, deny: 2 } as const

const hostMatches = (rule: RuleRow, shape: HostPort) =>
  rule.host === null ||
  (rule.host.includes(':') ? rule.host === `${shape.host}:${shape.port}` : rule.host === shape.host)

const fold = (s: string) => s.normalize('NFKC').toLowerCase()

/** 道具の名前を大小文字を区別せずに扱うサーバーがあるので、拒否と承認の Rule は畳んで比べる（迷えば当たる側） */
const mcpMatches = (rule: RuleRow, mcp: RequestShape['mcp'], loose: boolean) => {
  // 道具を名指さない許可の Rule は、道具の呼び出しを許さない。拒否と承認の Rule は当てる（迷えば当たる側）
  if (rule.rpcMethod === null && rule.tool === null)
    return loose || mcp === undefined || mcp.method !== 'tools/call'
  if (!mcp) return false
  const same = (a: string, b: string) => (loose ? fold(a) === fold(b) : a === b)
  return (
    (rule.rpcMethod === null || same(rule.rpcMethod, mcp.method)) &&
    (rule.tool === null || (mcp.tool !== undefined && same(rule.tool, mcp.tool)))
  )
}

// 道具を呼ぶ前に毎回尋ねないよう、Rule に当たらない配管は、既定が承認なら通す。
const plumbing = new Set(['initialize', 'notifications/initialized', 'tools/list'])

/** 当たった Rule のうち、拒否、承認、許可の順に厳しいものを採る。同じ厳しさなら id の小さい Rule */
export const decide = (
  assignment: { readonly defaultDecision: Decision; readonly rules: readonly RuleRow[] },
  shape: RequestShape,
): { readonly decision: Decision; readonly rule: RuleRow | undefined } => {
  const hit = assignment.rules
    .filter(
      (r) =>
        (r.method === '*' || r.method === shape.method) &&
        hostMatches(r, shape) &&
        matchPath(r.path, shape.path, r.decision === 'allow' ? 'exact' : 'loose') &&
        mcpMatches(r, shape.mcp, r.decision !== 'allow'),
    )
    .toSorted((a, b) => severity[b.decision] - severity[a.decision] || a.id - b.id)[0]
  const found = hit
    ? { decision: hit.decision, rule: hit }
    : { decision: assignment.defaultDecision, rule: undefined }
  if (!hit && found.decision === 'ask' && shape.mcp && plumbing.has(shape.mcp.method))
    return { decision: 'allow', rule: undefined }
  // 広く許した Connection（Default Decision が許可）だけは、定義が変わった道具も止めずに通す
  if (shape.mcp?.changed && found.decision === 'allow' && assignment.defaultDecision !== 'allow')
    return { decision: 'ask', rule: found.rule }
  return found
}

/** 判断の入口はこれ 1 つ */
export const judge = (agent: string, connectionId: string, shape: RequestShape): I<Judgment> =>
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
    return {
      kind: 'decided' as const,
      ...decide({ defaultDecision: row.decision, rules: found }, shape),
    }
  })

export class NotAssigned extends Data.TaggedError('NotAssigned')<{
  readonly agent: string
  readonly connectionId: string
}> {}
export class BadPattern extends Data.TaggedError('BadPattern')<{ readonly reason: string }> {}

const literal = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/

/** 書き方が正しければ undefined、だめなら理由 */
const mcpMethods = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']

export const validateRule = (
  r: Pick<RuleRow, 'host' | 'method' | 'path'> & Partial<Pick<RuleRow, 'rpcMethod' | 'tool'>>,
): string | undefined => {
  if (r.rpcMethod != null && !mcpMethods.includes(r.rpcMethod))
    return `rpc ${r.rpcMethod} は ${mcpMethods.join('、')} のどれかで書く`
  if (r.tool != null && !/^[A-Za-z0-9_.-]{1,128}$/.test(r.tool))
    return `tool ${r.tool} は英数字と _ . - の名前で書く`
  if (r.tool != null && r.rpcMethod != null && r.rpcMethod !== 'tools/call')
    return '--tool は tools/call にだけ付けられる'
  if (r.method !== '*' && !/^[A-Z]+$/.test(r.method))
    return `method ${r.method} は大文字の名前か * で書く`
  if (r.host !== null && !/^[a-z0-9.-]+(:[1-9][0-9]{0,4})?$/.test(r.host))
    return `host ${r.host} は小文字の host か host:port で書く`
  if (r.host?.includes(':') && Number(r.host.split(':')[1]) > 65535) return 'port が大きすぎる'
  if (!r.path.startsWith('/')) return 'path の型は / で始める'
  const segments = r.path === '/' ? [] : r.path.slice(1).split('/')
  for (const [i, s] of segments.entries()) {
    if (s === '**') {
      if (i !== segments.length - 1) return '** は末尾にだけ書ける'
    } else if (s !== '*' && (s === '.' || s === '..' || !literal.test(s)))
      return `path の区切り '${s}' は、* か、% も * も含まない 1 区切りの文字列で書く`
  }
  return undefined
}

export const addRule = (rule: NewRule): I<RuleRow, NotAssigned | BadPattern> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const reason = validateRule(rule)
    if (reason !== undefined) return yield* new BadPattern({ reason })
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [assigned] = yield* tx
          .select()
          .from(assignments)
          .where(
            and(eq(assignments.agent, rule.agent), eq(assignments.connectionId, rule.connectionId)),
          )
        if (assigned === undefined)
          return yield* new NotAssigned({ agent: rule.agent, connectionId: rule.connectionId })
        const [row] = yield* tx
          .insert(rules)
          .values({
            ...rule,
            rpcMethod: rule.rpcMethod ?? null,
            tool: rule.tool ?? null,
            createdAt: new Date(),
          })
          .returning()
        return row!
      }),
    )
  })

export const listRules = (
  filter: { agent?: string; connectionId?: string } = {},
): I<readonly RuleRow[]> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    return yield* db
      .select()
      .from(rules)
      .where(
        and(
          filter.agent === undefined ? undefined : eq(rules.agent, filter.agent),
          filter.connectionId === undefined
            ? undefined
            : eq(rules.connectionId, filter.connectionId),
        ),
      )
      .orderBy(asc(rules.id))
  })

export const removeRule = (id: number): I<boolean> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const gone = yield* db.delete(rules).where(eq(rules.id, id)).returning({ id: rules.id })
    return gone.length > 0
  })
