// 本物の確認と試用の script が使う、本番と同じ形の経路（Credential Gateway、中継、私設 CA）を起こして片付ける。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureCa } from '@kurumi/credential-gateway/ca'
import {
  type CredentialGateway,
  type GatewayLog,
  startCredentialGateway,
} from '@kurumi/credential-gateway/gateway'
import { Effect, Exit, Scope } from 'effect'

import { startRelay, stopRelay } from '../relay.ts'
import type { DockerConfig } from '../sandbox.ts'

export const agentImage = 'kurumi-agent:sdk-0.3.332-r2'
const relayPort = 3128

export type RealStack = {
  readonly dockerConfig: DockerConfig
  readonly gateway: CredentialGateway
  readonly gatewayLogs: readonly GatewayLog[]
  /** 本物の値。確認のプロセスだけが持ち、応答に混ざらないことを確かめるのに使う */
  readonly credentials: { readonly anthropic: string; readonly github: string }
  readonly stop: () => Promise<void>
}

/**
 * 本物の資格情報は環境変数から読み、ゲートウェイに渡した後で環境から消す（子のプロセスに残さない）。
 * `GITHUB_REAL_PAT` は GitHub を使わない script では無くてよい。
 */
export const startRealStack = async (options: {
  readonly agentLabel: string
  readonly relayName: string
  /** 省くと一時ディレクトリに作り、`stop` で消す */
  readonly pkiDir?: string
  /** モデルを呼ばない script 用。`CLAUDE_REAL_TOKEN` が無くても、使えない値で起こす */
  readonly modelOptional?: true
}): Promise<RealStack> => {
  const anthropic =
    process.env['CLAUDE_REAL_TOKEN'] ??
    (options.modelOptional ? 'anthropic-token-not-provided' : '')
  if (!anthropic) throw new Error('CLAUDE_REAL_TOKEN is missing')
  const github = process.env['GITHUB_REAL_PAT'] ?? 'github-pat-not-provided'
  delete process.env['CLAUDE_REAL_TOKEN']
  delete process.env['GITHUB_REAL_PAT']

  const pkiDir = options.pkiDir ?? mkdtempSync(join(tmpdir(), 'kurumi-real-pki-'))
  const scope = Scope.makeUnsafe()
  const gatewayLogs: GatewayLog[] = []
  const ca = await Effect.runPromise(ensureCa(pkiDir))
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      credentials: { anthropic, github },
      log: (entry) => {
        gatewayLogs.push(entry)
        console.error(`[gateway] ${JSON.stringify(entry)}`)
      },
    }).pipe(Scope.provide(scope)),
  )
  const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
  await Effect.runPromise(
    startRelay({
      image: agentImage,
      name: options.relayName,
      port: relayPort,
      gatewayPort: gateway.port,
      label: 'kurumi.relay=real-checks',
      user,
    }),
  )
  return {
    dockerConfig: {
      image: agentImage,
      relay: { name: options.relayName, port: relayPort },
      caBundlePath: ca.bundlePath,
      git: { name: 'Kurumi', email: '29683674+ashigirl96@users.noreply.github.com' },
      user,
      label: options.agentLabel,
    },
    gateway,
    gatewayLogs,
    credentials: { anthropic, github },
    stop: async () => {
      await Effect.runPromise(stopRelay(options.relayName).pipe(Effect.ignore))
      await Effect.runPromise(Scope.close(scope, Exit.void))
      rmSync(pkiDir, { recursive: true, force: true })
    },
  }
}
