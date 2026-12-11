/** Connection と Agent の名前の規則 */
export const nameRule = /^[a-z0-9][a-z0-9-]{0,62}$/

export type HostPort = { readonly host: Lowercase<string>; readonly port: number }

export type HostPortKey = `${string}:${number}`

export const keyOf = (d: HostPort): HostPortKey => `${d.host}:${d.port}`

// Node は受けたヘッダー名を小文字にするので、大文字の名前ではクライアントの同じヘッダーを上書きできない
export type Attachment =
  | { readonly kind: 'header'; readonly header: Lowercase<string>; readonly prefix: string }
  | { readonly kind: 'basic'; readonly username: string }

export type Destination = HostPort & { readonly attach: Attachment }

export type Credential = {
  readonly connection: string
  readonly attach: Attachment
  readonly secret: string
}

/** Codemode の Plugin の名前と、その Plugin の設定で秘密を入れる欄の名前 */
export type PluginBinding = { readonly name: string; readonly secretField: string }

/** Host が保管する Connection。どの Agent が使ってよいかは Grant が決める */
export type Connection = {
  readonly name: string
  readonly destinations: readonly Destination[]
  readonly plugin?: PluginBinding
}

/** Agent が Connection を使ってよい権限。Plugin を無効にしても Credential は使える */
export type Grant = {
  readonly connection: string
  readonly destinations: readonly Destination[]
  readonly plugin?: PluginBinding & { readonly enabled: boolean }
}

/** 1 度の読みで得る、Agent の Grant の写し。Credential の表・Codemode の設定・Action の案内は、すべてこれから作る */
export type GrantSnapshot = {
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly grants: readonly Grant[]
}

export type Template = {
  readonly destinations: readonly Destination[]
  readonly secretPrefix: string
  readonly plugin?: PluginBinding
}

const bearer: Attachment = { kind: 'header', header: 'authorization', prefix: 'Bearer ' }

const modelApiHost: HostPort = { host: 'api.anthropic.com', port: 443 }

export const modelApi = keyOf(modelApiHost)

export const templates: Readonly<Record<string, Template>> = {
  anthropic: {
    destinations: [{ ...modelApiHost, attach: bearer }],
    secretPrefix: 'sk-ant-oat',
  },
  github: {
    destinations: [
      { host: 'github.com', port: 443, attach: { kind: 'basic', username: 'x-access-token' } },
      { host: 'api.github.com', port: 443, attach: bearer },
    ],
    secretPrefix: 'github_pat_',
    plugin: { name: 'github', secretField: 'token' },
  },
}
