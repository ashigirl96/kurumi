export const connectionStates = ['usable', 'reconnect', 'stopped'] as const

/** host は小文字。https だけ */
export type HostPort = { readonly host: string; readonly port: number }

/** 秘密の値の組。静的な 1 つの値は { value }、Slack の app は { appToken, botToken } */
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

/** Route ごとに確かめた宛先。どれも `destinations` の部分集合 */
export type Routes = { readonly cli?: { readonly destinations: readonly HostPort[] } }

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
}
