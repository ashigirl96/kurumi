import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type CredentialGateway, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import type { EntranceHandler } from '@kurumi/credential-gateway/request'
import { type MemoryPorts, type MemorySeed, memoryPorts } from '@kurumi/credential-gateway/testing'
import { Effect, Exit, Scope } from 'effect'

import { startRelay, stopRelay } from '../relay.ts'
import { agentImageTag, type DockerConfig } from '../sandbox.ts'

const relayPort = 3128

/** ゲートウェイはこの Agent にだけ資格情報を差し込む */
export const realAgent = 'real'
export const realGit = { name: 'Kurumi', email: '29683674+ashigirl96@users.noreply.github.com' }

export type RealStack = {
  readonly dockerConfig: DockerConfig
  readonly gateway: CredentialGateway
  /** 判断した要求の記録（`ports.seen`）は、本番の `gateway_requests` の行と同じ形 */
  readonly ports: MemoryPorts
  readonly credentials: { readonly anthropic: string; readonly github: string }
  readonly stop: () => Promise<void>
}

export const startRealStack = async (options: {
  readonly agentLabel: string
  readonly relayName: string
  readonly pkiDir?: string
  readonly modelOptional?: true
  /** Connector の Route の確認が足す。入口、偽の上流、Connection の seed */
  readonly connector?: {
    readonly entrance: EntranceHandler
    readonly upstreams: Readonly<Record<string, string>>
    readonly seed: MemorySeed
  }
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
  const memory = memoryPorts(options.connector?.seed)
  const wrapped = {
    ...memory,
    records: {
      ...memory.records,
      close: (...args: Parameters<typeof memory.records.close>) => {
        console.error(`[gateway] ${JSON.stringify({ ...memory.seen[args[0]]?.entry, ...args[1] })}`)
        return memory.records.close(...args)
      },
    },
  }
  const ca = await Effect.runPromise(ensureCa(pkiDir))
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      credentials: new Map([[realAgent, { model: anthropic, github }]]),
      ports: wrapped,
      ...(options.connector && {
        entrance: options.connector.entrance,
        upstreams: options.connector.upstreams,
      }),
      log: (entry) => console.error(`[gateway] ${JSON.stringify(entry)}`),
    }).pipe(Scope.provide(scope)),
  )
  const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
  const start = startRelay({
    image: agentImageTag(),
    name: options.relayName,
    port: relayPort,
    gatewayPort: gateway.port,
    label: 'kurumi.relay=real-checks',
    user,
  })
  await Effect.runPromise(start)
  return {
    dockerConfig: {
      image: agentImageTag(),
      relay: { name: options.relayName, port: relayPort, start },
      caBundlePath: ca.bundlePath,
      user,
      label: options.agentLabel,
    },
    gateway,
    ports: memory,
    credentials: { anthropic, github },
    stop: async () => {
      await Effect.runPromise(stopRelay(options.relayName).pipe(Effect.ignore))
      await Effect.runPromise(Scope.close(scope, Exit.void))
      rmSync(pkiDir, { recursive: true, force: true })
    },
  }
}
