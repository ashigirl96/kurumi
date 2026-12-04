import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'

import type {
  Connection,
  ConnectionState,
  ConnectorRef,
  Credential,
  HostPort,
} from '@kurumi/connections/model'
import type { ConnectionUnavailable } from '@kurumi/connections/store'
import type { Decision, RequestShape, Judgment } from '@kurumi/settings/judge'
import type { Scope } from 'effect'
import { Data, type Effect } from 'effect'

export type Route = 'cli' | 'connector' | 'mcp'

/** 要求の持ち主。Turn か、Turn を持たない予定の回の確認のどちらか一方だけ */
export type Owner =
  | { readonly turnId: number; readonly occurrenceId?: undefined }
  | { readonly occurrenceId: number; readonly turnId?: undefined }

/** `register` で受けた許可から作る。token は記録に出さない */
export type TurnRef = Owner & {
  readonly token: string
  readonly agent: string
  /** 会話のある Turn。承認を利用者に尋ねられるのは、この Turn だけ */
  readonly interactive: boolean
  /** 登録の前の試し。判断と承認の扱いは本物と同じで、送る直前に GET と HEAD のほかを断る */
  readonly trial?: boolean
}

/**
 * Wake Check の登録の持ち主。Turn の token とは別の表（`registerCheck`）に置くので、プロキシの認証には通らず、
 * Host が受け取った `EntranceContext` だけで使える。`trial` は登録の前の試しで、持ち主は登録しているターン
 */
export type CheckOwner =
  | { readonly kind: 'occurrence'; readonly occurrenceId: number }
  | { readonly kind: 'trial'; readonly turnId: number }

export const ownerOf = (o: Owner): Owner =>
  o.turnId === undefined ? { occurrenceId: o.occurrenceId } : { turnId: o.turnId }

/** Connector Sandbox の表の鍵。Turn と確認の持ち主が、番号だけでは重ならないよう種類を頭に付ける */
export const ownerKey = (o: Owner) =>
  o.turnId === undefined ? `occurrence:${o.occurrenceId}` : `turn:${o.turnId}`

/** Route の入口が作る、判断と送信に使う 1 つの形。作った後は誰も書き換えない */
export type JudgedRequest = {
  readonly destination: HostPort
  readonly method: string
  /** 判断に使い、そのまま送る */
  readonly path: string
  /** '' か '?…'。判断に使わず、そのまま送る。記録には名前だけ */
  readonly query: string
  /** 送ってよいと入口が決めたものだけ。Credential のヘッダーは `handle` が付ける */
  readonly headers: Headers
  /** stream は CLI の Route だけ。流しながら大きさと要約値を数える */
  readonly body: Uint8Array | Readable | null
  readonly mcp?: RequestShape['mcp']
}

export const shapeOf = (judged: JudgedRequest): RequestShape => ({
  ...judged.destination,
  method: judged.method,
  path: judged.path,
  ...(judged.mcp && { mcp: judged.mcp }),
})

export type RefusalKind =
  | 'unassigned'
  | 'destination'
  | 'malformed'
  | 'denied'
  | 'trial-write'
  | 'approval-required'
  | 'approval-denied'
  | 'approval-unanswered'
  | 'connection-missing'
  | 'connection-stopped'
  | 'connection-reconnect'
  | 'egress'
  | 'address'
  | 'internal'

/** message は Agent が読む。Credential の値と Rule の一覧は入れない */
export type Refusal = { readonly kind: RefusalKind; readonly message: string }

export type Submission = {
  readonly turn: TurnRef
  readonly route: Route
  readonly connectionId: string
  /** 入口が先に知っている宛先（CLI の Route では `CONNECT` の宛先）。`parse` が断ったときの記録にだけ使う。判断と送信は `JudgedRequest.destination` を使う */
  readonly at?: HostPort
  /** 入口の仕事はこれだけ。確かめた写し（Connection）に照らして、受け取った要求を 1 つの形にする */
  readonly parse: (connection: Connection) => JudgedRequest | Refusal
  /** 確かめていない札。記録にだけ使い、判断には使わない（Connector の Route） */
  readonly labels?: Labels
  /** 承認を待つ間に、利用者へ表示を出し終えたときに呼ぶ */
  readonly waiting?: Effect.Effect<void>
  /** 承認を待つ要求が中断されたときに、その理由を答える。無ければ Turn の終わり */
  readonly ended?: () => CallEnd
  /** 送信から応答のヘッダーまでの上限。承認を待つ時間は数えない */
  readonly sendTimeoutMs?: number
}

type Labels = { readonly connector: string; readonly action: string }

export type Outcome =
  | { readonly kind: 'sent'; readonly response: Response }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'unknown' }

export class PortFailure extends Data.TaggedError('PortFailure')<{ readonly cause: unknown }> {}

type Port<A, E = never> = Effect.Effect<A, E | PortFailure>

type RecordId = number

/** 秘密も本文もクエリの値も入らない */
export type RequestEntry = Owner & {
  readonly agent: string
  /** 'egress' は Connection を使わない通信 */
  readonly route: Route | 'egress'
  readonly connectionId: string | null
  readonly connectionName: string | null
  /** 宛先が決まる前に断った Connector・MCP の要求は、host と port が null */
  readonly host: string | null
  readonly port: number | null
  /** 復号しない通信（tunnel）は、method と path と queryNames が null */
  readonly method: string | null
  readonly path: string | null
  readonly queryNames: readonly string[] | null
  /** MCP の Route の、検査を通った JSON-RPC の method と道具の名前。`toolChanged` は `tools/call` だけが持つ */
  readonly rpcMethod: string | null
  readonly tool: string | null
  readonly toolChanged: boolean | null
  readonly decision: Decision | null
  /** 決め手。Rule なら '12: allow GET /repos/*', Default Decision なら 'default' */
  readonly rule: string | null
  readonly labels?: Labels
}

type ApprovalAnswer = 'approved' | 'denied' | 'unanswered'

export type RequestResult = {
  readonly outcome: 'sent' | 'refused' | 'unknown'
  readonly refusal?: RefusalKind
  /** 尋ねたときだけ。誰がいつ答えたか（答えが無ければ無し） */
  readonly approval?: ApprovalAnswer
  readonly answeredBy?: string
  readonly answeredAt?: Date
  /** 上流の status */
  readonly status?: number
  readonly bodyBytes?: number
  readonly bodySha256?: string
}

export type GatewayPorts = {
  readonly connections: {
    /** 秘密を含まない */
    readonly get: (id: string) => Port<Connection | undefined>
    /** その宛先の付け方が名指す欄だけを返す。付け方が null なら null */
    readonly credential: (
      id: string,
      to: HostPort,
    ) => Port<Credential | null, ConnectionUnavailable>
  }
  readonly assignments: {
    readonly cliRoute: (agent: string, to: HostPort) => Port<string | undefined>
    readonly judge: (agent: string, connectionId: string, shape: RequestShape) => Port<Judgment>
    readonly egress: (agent: string, to: HostPort) => Port<'allow' | 'deny'>
  }
  readonly records: {
    readonly open: (entry: RequestEntry) => Port<RecordId>
    readonly close: (id: RecordId, result: RequestResult) => Port<void>
    /** 承認した要求を、送る直前に 1 回の書き込みで記録する */
    readonly sending: (id: RecordId, approved: { by: string; at: Date }) => Port<void>
  }
  readonly approvals?: ApprovalPort
  /** 利用者への知らせ。送る判断を変えず、失敗しても要求は止めない */
  readonly notices?: {
    /** 広く許した Connection が、確かめた後に定義の変わった道具を呼ぶとき */
    readonly toolChanged: (n: {
      readonly agent: string
      readonly connection: Pick<Connection, 'id' | 'name'>
      readonly tool: string
      /** 利用者が確かめた定義の要約値。確かめ直すと変わる */
      readonly pinned: string | undefined
    }) => Effect.Effect<void>
  }
}

/** 承認を待つ要求。Credential を付ける前の値で、待っている fiber が持つ同じ値を、承認の後に送る */
export type PendingApproval = {
  readonly id: string
  readonly turn: TurnRef
  readonly route: 'connector' | 'mcp'
  readonly connection: Pick<Connection, 'id' | 'name' | 'service'>
  readonly request: JudgedRequest
  readonly bodySha256: string | null
  readonly labels?: Labels
  readonly expiresAt: Date
}

/** 答えの前に要求が終わった理由。`call-ended` は、Turn は続くのに呼び出しが先に終わった（Connector Sandbox を捨てた、Agent が待つのをやめた） */
export type CallEnd = 'turn-ended' | 'call-ended'

export type ApprovalResult =
  | { readonly answer: 'approved'; readonly by: string; readonly at: Date }
  | { readonly answer: 'denied'; readonly by: string; readonly at: Date }
  | { readonly answer: 'unanswered'; readonly why: 'timeout' | CallEnd }

/** `shown` は、利用者への表示を出し終えたときに走る。表示できなければ失敗し、許可にはしない。`ended` は、中断の理由を答える */
export type ApprovalPort = {
  readonly request: (
    pending: Omit<PendingApproval, 'expiresAt'>,
    shown: Effect.Effect<void>,
    ended?: () => CallEnd,
  ) => Effect.Effect<ApprovalResult, Error>
}

export const refusalOfState = (state: Exclude<ConnectionState, 'usable'>): RefusalKind =>
  state === 'stopped' ? 'connection-stopped' : 'connection-reconnect'

/** Connector Sandbox に返す、1 つの要求の結果。`unknown` は送り始めた後で結果を得られなかったとき（送り直さない） */
export type Reply =
  | {
      readonly kind: 'response'
      readonly status: number
      readonly headers: readonly (readonly [string, string])[]
      readonly body64: string
    }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'unknown' }

export type CallSpec = {
  readonly connectionId: string
  readonly connector: ConnectorRef
  readonly action: string
  /** 承認を利用者の DM に出したときに呼ぶ。Agent に「待っている」と知らせるため */
  readonly onWaiting?: () => void
}

/** Host が見た事実。Connector の申告ではない */
export type Seen = {
  readonly sent: number
  readonly refused: readonly Refusal[]
  readonly unknown: number
}

/** `submit` の失敗は無い（断るのも結果の 1 つ）。`close` の後の `submit` は `malformed` で断る */
export type Call = {
  readonly id: string
  readonly submit: (raw: unknown) => Effect.Effect<Reply>
  readonly seen: Effect.Effect<Seen>
  readonly close: Effect.Effect<void>
}

/** 入口の処理の中でだけ手に入る。Credential の付与を頼めるのは、開いた呼び出しが生きている間だけ */
export type EntranceContext = {
  readonly turn: TurnRef
  /** Turn の終わり（`revoke`）で閉じる */
  readonly scope: Scope.Scope
  /** Turn の取り消しで中断する */
  readonly signal: AbortSignal
  readonly openCall: (spec: CallSpec) => Effect.Effect<Call, Refusal>
}

export type EntranceHandler = (
  ctx: EntranceContext,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>
