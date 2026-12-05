import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureCa } from '@kurumi/credential-gateway/ca'
import { candidateSeed } from '@kurumi/credential-gateway/candidate-seed'
import { type CredentialGateway, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import type { ApprovalPort, EntranceHandler } from '@kurumi/credential-gateway/request'
import { type MemoryPorts, type MemorySeed, memoryPorts } from '@kurumi/credential-gateway/testing'
import { Effect, Exit, Scope } from 'effect'

import { agentImageTag, type DockerConfig } from '../sandbox/agent-sandbox.ts'
import { startRelay, stopRelay } from '../sandbox/relay.ts'

const relayPort = 3128

/** この Agent にだけ、同梱の候補から作った Connection を割り当てる */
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
  /** 承認の口。承認の要る要求を、利用者への表示と答えを待つ形で確かめるときに渡す */
  readonly approvals?: ApprovalPort
  /** 'host:port' から上流の基底 URL。本物の宛先に出さず、偽の上流に向ける */
  readonly upstreams?: Readonly<Record<string, string>>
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
  // 同梱の候補から作った Connection と Assignment で、本番と同じ道（`handle`）を通す。
  const candidates = candidateSeed({ [realAgent]: { model: anthropic, github } })
  const memory = memoryPorts({
    connections: [
      ...(candidates.connections ?? []),
      ...(options.connector?.seed.connections ?? []),
    ],
    credentials: { ...candidates.credentials, ...options.connector?.seed.credentials },
    assignments: [
      ...(candidates.assignments ?? []),
      ...(options.connector?.seed.assignments ?? []),
    ],
    ...(candidates.egress && { egress: candidates.egress }),
    ...(options.approvals && { approvals: options.approvals }),
  })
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
      ports: wrapped,
      ...(options.connector && { entrance: options.connector.entrance }),
      ...(options.upstreams === undefined && options.connector === undefined
        ? {}
        : { upstreams: { ...options.upstreams, ...options.connector?.upstreams } }),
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
