// 本物の Docker で、ターンのネットワークと中継の扱いを確かめる。秘密は使わない。
// KURUMI_REAL_CHECKS=1 のときだけ流れる。
import { afterAll, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { agentImageTag, dockerSandbox } from '../sandbox/agent-sandbox.ts'
import { type RelayConfig, startRelay, stopRelay } from '../sandbox/relay.ts'
import { docker, realChecksEnabled } from './support.ts'

const relay: RelayConfig = {
  image: agentImageTag(),
  name: 'kurumi-real-gone-relay',
  port: 3128,
  gatewayPort: 1,
  label: 'kurumi.relay=real-gone',
  user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
}
const agentLabel = 'kurumi.agent=real-gone'
const sandbox = dockerSandbox({
  image: agentImageTag(),
  relay: { name: relay.name, port: relay.port, start: startRelay(relay) },
  caBundlePath: '/dev/null',
  user: relay.user,
  label: agentLabel,
})
const turn = (name: string) => ({
  name,
  configDir: '',
  workspaceDir: '',
  homeDir: '',
  token: 't',
  git: { name: 'Kurumi', email: 'kurumi@example.invalid' },
  agentConfigDir: '',
  attachmentsDir: '',
})
const attached = (network: string) =>
  docker('network', 'inspect', '--format', '{{range .Containers}}{{.Name}} {{end}}', network)

describe.skipIf(!realChecksEnabled)('ホストが動いたまま中継が消える', () => {
  afterAll(async () => {
    await Effect.runPromise(sandbox.sweep.pipe(Effect.ignore))
    await Effect.runPromise(stopRelay(relay.name).pipe(Effect.ignore))
  })

  for (const remove of [['rm', '-f'], ['kill']]) {
    test(`docker ${remove.join(' ')} の後のターンが中継に繋がる`, async () => {
      await Effect.runPromise(startRelay(relay))
      await docker(...remove, relay.name)
      const t = turn(`kurumi-real-gone-${remove[0]}`)
      const exit = await Effect.runPromise(sandbox.createNetwork(t).pipe(Effect.exit))
      expect(exit._tag).toBe('Success')
      expect(await attached(t.name)).toContain(relay.name)
      await Effect.runPromise(sandbox.dispose(t))
    }, 30_000)
  }

  test('同時に始まった 2 つのターンが、同じ起こし直した中継に繋がる', async () => {
    await Effect.runPromise(startRelay(relay))
    await docker('rm', '-f', relay.name)
    const turns = [turn('kurumi-real-gone-a'), turn('kurumi-real-gone-b')]
    await Effect.runPromise(
      Effect.all(
        turns.map((t) => sandbox.createNetwork(t)),
        { concurrency: 'unbounded' },
      ),
    )
    for (const t of turns) expect(await attached(t.name)).toContain(relay.name)
    for (const t of turns) await Effect.runPromise(sandbox.dispose(t))
  }, 30_000)

  test('--rm の削除と重なった後片付けが、ターンのネットワークを消す', async () => {
    const t = turn('kurumi-real-gone-overlap')
    await Effect.runPromise(sandbox.createNetwork(t))
    await docker(
      'run',
      '-d',
      '--rm',
      '--name',
      t.name,
      '--label',
      agentLabel,
      '--network',
      t.name,
      '--entrypoint',
      'sleep',
      agentImageTag(),
      '300',
    )
    const daemonRemoval = docker('rm', '-f', t.name)
    // daemon は最初の rm を受けた時点で削除中の印を立てるので、少し遅れて送る rm が削除中に届く
    await Bun.sleep(50)
    // dispose と同時に送った素の rm が断られれば、dispose の rm も削除の最中に届いている
    const [probe] = await Promise.all([
      docker('rm', '-f', t.name).then(() => 'removed', String),
      Effect.runPromise(sandbox.dispose(t)),
    ])
    await daemonRemoval
    expect(probe).toContain('already in progress')
    expect(await docker('network', 'ls', '-q', '--filter', `name=^${t.name}$`)).toBe('')
  }, 30_000)
})
