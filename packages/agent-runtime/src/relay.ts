import { Effect } from 'effect'

import { DockerCommandFailed, dockerOutput } from './sandbox.ts'

export type RelayConfig = {
  /** 秘密を持たないので、エージェントのイメージを使う（bun が入っている） */
  readonly image: string
  readonly name: string
  /** ターンのネットワークの中で待つ port */
  readonly port: number
  /** ホストで待つ Credential Gateway の port */
  readonly gatewayPort: number
  readonly label: string
  /** `uid:gid` */
  readonly user: string
}

// 受けた TCP をそのまま流すだけ。秘密も、宛先の判断も持たない。
const forwarder = (config: RelayConfig) => `
import { connect, createServer } from 'node:net'
createServer((client) => {
  const up = connect(${config.gatewayPort}, 'host.docker.internal')
  client.pipe(up).pipe(client)
  const close = () => (client.destroy(), up.destroy())
  up.on('error', close)
  client.on('error', close)
  up.on('close', close)
  client.on('close', close)
}).listen(${config.port}, '0.0.0.0', () => console.log('listening'))
`

export const relayRunArgs = (config: RelayConfig): string[] => [
  'run',
  '-d',
  '--rm',
  '--name',
  config.name,
  '--label',
  config.label,
  // 外へ出る側は bridge。ターンのネットワークは起動後に `docker network connect` で足す
  '--network',
  'bridge',
  // ネットワークの間でパケットを転送しない。コンテナの netns の既定は 1 だった
  '--sysctl',
  'net.ipv4.ip_forward=0',
  '--sysctl',
  'net.ipv4.conf.all.forwarding=0',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--read-only',
  '--tmpfs',
  '/tmp',
  '--user',
  config.user,
  '--memory',
  '128m',
  '--pids-limit',
  '64',
  config.image,
  'bun',
  '-e',
  forwarder(config),
]

export const stopRelay = (name: string): Effect.Effect<void, DockerCommandFailed> =>
  Effect.asVoid(dockerOutput('rm', '-f', name))

/** 同じ名前の中継があれば作り直し、待ち始めるまで待つ。ホストは起動のたびに呼ぶ */
export const startRelay = (config: RelayConfig): Effect.Effect<void, DockerCommandFailed> =>
  Effect.gen(function* () {
    yield* stopRelay(config.name)
    yield* dockerOutput(...relayRunArgs(config))
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((yield* dockerOutput('logs', config.name)).includes('listening')) return undefined
      yield* Effect.sleep('100 millis')
    }
    return yield* new DockerCommandFailed({
      args: ['logs', config.name],
      cause: 'the relay did not start listening',
    })
  })
