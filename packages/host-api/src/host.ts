import { Schema } from 'effect'

export const HostStatus = Schema.Struct({
  startedAt: Schema.Number,
  home: Schema.String,
  pid: Schema.Number,
  runningRuns: Schema.Number,
  /** 動いている Run に当たらない Agent Sandbox の数。Docker に問い合わせられないときは unknown */
  leftoverSandboxes: Schema.Union([Schema.Number, Schema.Literal('unknown')]),
})
export type HostStatus = typeof HostStatus.Type

/** Host・CLI・Web の中継が共に使う Kurumi Home の場所 */
export const kurumiHome = (env: Record<string, string | undefined>, userHome: string) => {
  const home = env['KURUMI_HOME'] ?? `${userHome}/.kurumi`
  // docker run -v は相対パスを名前付きボリュームと読む
  return home.startsWith('/') ? home : `${process.cwd()}/${home}`
}

/** Web のページが入場のトークンを付けるヘッダー。Web のサーバーが確かめ、Host へは流さない */
export const webTokenHeader = 'x-kurumi-web-token'

/** Host が起動のたびに書く、Host API の資格情報のファイル（0600）。CLI と Web の中継がここから読む */
export const hostTokenPath = (home: string) => `${home}/host-token`
