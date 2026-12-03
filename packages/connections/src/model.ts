export const connectionStates = ['usable', 'reconnect', 'stopped'] as const

/** host は小文字。https だけ */
export type HostPort = { readonly host: string; readonly port: number }

/** 秘密の値の組。静的な 1 つの値は { value }、Slack の app は { appToken, botToken }、OAuth の Connection は { value }（アクセストークン） */
export type Credential = Readonly<Record<string, string>>

export type Attachment =
  // format の `{欄}` を Credential の値に置き換える。replaces は、一緒に落とすほかの認証ヘッダー
  | {
      readonly kind: 'header'
      readonly header: string
      readonly format: string
      readonly replaces?: readonly string[]
    }
  // authorization: Basic base64(`${username}:${値}`)
  | { readonly kind: 'basic'; readonly username: string; readonly field: string }

/** 利用者が確かめた、Credential を送ってよい宛先。付け方は宛先ごとに持つ */
export type Destination = HostPort & { readonly attach: Attachment | null }

export const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export type Method = (typeof methods)[number]
export const isMethod = (m: string): m is Method => (methods as readonly string[]).includes(m)

/** 上流が method や path を、判断した値とは別のものに読み替えうるヘッダー */
export const overrideHeaders = [
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
  'x-original-url',
  'x-original-uri',
  'x-rewrite-url',
  'x-forwarded-path',
  'x-forwarded-prefix',
  'x-forwarded-uri',
] as const

/** 同梱の Connector は名前だけ。外から足した Connector は、固定した木の digest も持つ。'mcp' は MCP のクライアント（`ConnectorRoute` には入らない） */
export type ConnectorRef =
  | { readonly name: string; readonly origin: 'shipped' }
  | { readonly name: string; readonly origin: 'added'; readonly digest: string }
  | { readonly name: 'mcp'; readonly origin: 'mcp' }

export const mcpRef: ConnectorRef = { name: 'mcp', origin: 'mcp' }

/** Kurumi が扱う MCP の版。先頭を initialize で出し、サーバーが選んだ版がこの中にあれば、その版で続ける */
export const mcpProtocols = ['2025-11-25', '2025-06-18'] as const
export type McpProtocol = (typeof mcpProtocols)[number]
export const isMcpProtocol = (v: unknown): v is McpProtocol => mcpProtocols.some((p) => p === v)

/** 利用者が確かめた MCP サーバー。protocol は確かめたときにサーバーが選んだ版、tools は道具ごとの定義の sha256 */
export type McpRoute = {
  readonly url: HostPort & { readonly path: string }
  readonly protocol: string
  readonly tools: Readonly<Record<string, string>>
}

/** Connector が使う宛先の別名の、利用者が確かめた写し。basePath は '/' で始まり '/' で終わる */
export type ConnectorTarget = HostPort & {
  readonly basePath: string
  readonly methods: readonly Method[]
  readonly headers: readonly string[]
}

export type ConnectorRoute = {
  readonly connector: ConnectorRef
  /** 確かめた宣言の sha256 */
  readonly declaration: string
  readonly targets: Readonly<Record<string, ConnectorTarget>>
}

/** Route ごとに確かめた宛先。どれも `destinations` の部分集合 */
export type Routes = {
  readonly cli?: { readonly destinations: readonly HostPort[] }
  readonly connector?: ConnectorRoute
  readonly mcp?: McpRoute
}

export type ConnectionState = (typeof connectionStates)[number]

/** 登録と置き換えのときに、Host が宛先へ送る確かめの要求 */
export type VerifyStep = HostPort & {
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly attach?: Attachment
  readonly okField?: string
  readonly account?: readonly string[]
}

/** 秘密を含まない。一覧と判断はこれだけを見る */
export type Connection = {
  readonly id: string
  readonly name: string
  readonly service: string
  readonly account: string | null
  readonly model: boolean
  readonly state: ConnectionState
  readonly destinations: readonly Destination[]
  readonly routes: Routes
  readonly verify: readonly VerifyStep[] | null
  /** OAuth の Connection だけが持つ */
  readonly oauth?: { readonly client: string; readonly scope: string }
}

/** 秘密を含まない。2 つの endpoint は、Credential の送り先として利用者が確かめたもの */
export type OAuthClient = {
  readonly name: string
  readonly clientId: string
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly isPublic: boolean
  /** 認可の要求に足す値（URLSearchParams の文字列） */
  readonly authorizeParams: string
}
