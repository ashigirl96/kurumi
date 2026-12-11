import type { GatewayEvent } from '@kurumi/credential-gateway/gateway'

/** Shell の Credential Gateway の記録で Host のログに出してよい欄。path・生のエラー・要求の中身は含めない */
export type ShellGatewayEvent = {
  readonly kind: GatewayEvent['kind']
  readonly connection: string | undefined
  readonly host: string | undefined
  readonly port: number | undefined
  readonly method: string | undefined
  readonly status: number | undefined
  readonly reason: string | undefined
}

/** 欄を 1 つずつ選ぶ。展開すると、Gateway の記録に欄が増えたとき、そのまま Host のログに出てしまう */
export const pickShellGatewayEvent = (event: GatewayEvent): ShellGatewayEvent => ({
  kind: event.kind,
  connection: 'connection' in event ? event.connection : undefined,
  host: 'host' in event ? event.host : undefined,
  port: 'port' in event ? event.port : undefined,
  method: 'method' in event ? event.method : undefined,
  status: 'status' in event ? event.status : undefined,
  reason: 'reason' in event ? event.reason : undefined,
})
