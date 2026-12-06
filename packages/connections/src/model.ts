/** host は小文字。https だけ */
export type HostPort = { readonly host: string; readonly port: number }

/** Credential Gateway が要求に秘密を付ける方法。どちらも、クライアントが付けた同じヘッダーを落としてから付ける */
export type Attachment =
  | { readonly kind: 'header'; readonly header: string; readonly prefix: string }
  // authorization: Basic base64(`${username}:${秘密}`)
  | { readonly kind: 'basic'; readonly username: string }

/** 秘密を送ってよい宛先と、その付け方 */
export type Destination = HostPort & { readonly attach: Attachment }

/** Credential Gateway に渡す、1 つの宛先の付け方と秘密 */
export type Credential = {
  readonly connection: string
  readonly attach: Attachment
  readonly secret: string
}

/** 秘密を含まない */
export type Connection = {
  readonly name: string
  readonly destinations: readonly Destination[]
}

/** `connection add <template>` が宛先と付け方を写す、同梱の雛形 */
export type Template = {
  readonly destinations: readonly Destination[]
  /** 秘密の値の頭。違う種類の値を取り違えて入れたときに断る */
  readonly prefix: string
}

const bearer: Attachment = { kind: 'header', header: 'authorization', prefix: 'Bearer ' }

export const templates: Readonly<Record<string, Template>> = {
  anthropic: {
    destinations: [{ host: 'api.anthropic.com', port: 443, attach: bearer }],
    prefix: 'sk-ant-oat',
  },
  github: {
    destinations: [
      { host: 'github.com', port: 443, attach: { kind: 'basic', username: 'x-access-token' } },
      { host: 'api.github.com', port: 443, attach: bearer },
    ],
    prefix: 'github_pat_',
  },
}
