import type { ConnectorRef } from '@kurumi/connections/model'
import type { VerifyFetch } from '@kurumi/connections/verify'
import type { KurumiHome, Origin, Places } from '@kurumi/home/home'
import type { System } from '@kurumi/home/system'

export type CliDeps = {
  origin: Origin
  places: Places
  homeOverride: string | undefined
  system: System
  /** 提供元に Credential を確かめる要求を送る */
  fetch: VerifyFetch
  /** 端末のときだけ。無ければ `--yes` が要る */
  confirm?: (question: string) => Promise<boolean>
  readValues: (prompts: readonly string[]) => Promise<string[]>
  out: (line: string) => void
  err: (line: string) => void
  openUrl: (url: string) => Promise<void>
  /** Connector の宣言を、Connector Sandbox から取り出す。信頼しない入力として返す。`mount` は固定した木 */
  declareConnector: (connector: ConnectorRef, image: string, mount?: string) => Promise<unknown>
  /** 外から足す Connector の木を、取得の sandbox で空の置き場に取る */
  fetchConnector: (o: {
    source: string
    stage: string
    sourceDir?: string
    image: string
  }) => Promise<void>
}

type Input = {
  args: string[]
  options: Record<string, string | undefined>
  lists: Record<string, readonly string[]>
  ctx: { deps: CliDeps; home: KurumiHome }
}
export type Handler = (input: Input) => Promise<number | void>
