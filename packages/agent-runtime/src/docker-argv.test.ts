import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { type ConnectorConfig, connectorFetchArgs, connectorRunArgs } from './connector-sandbox.ts'
import { type DockerConfig, type TurnSandbox, dockerRunArgs } from './sandbox.ts'

const agent: DockerConfig = {
  image: 'kurumi-agent:0123456789ab',
  relay: { name: 'kurumi-relay', port: 3128, start: Effect.void },
  caBundlePath: '/host/pki/bundle.crt',
  user: '1001:1001',
  label: 'kurumi.agent=1',
  limits: { memory: '3g', cpus: '4', pids: 512 },
}
const turn: TurnSandbox = {
  name: 'kurumi-turn-1',
  configDir: '/host/cfg',
  workspaceDir: '/host/work',
  homeDir: '/host/home',
  agentConfigDir: '/host/agent/config',
  attachmentsDir: '/host/agent/attachments',
  token: 'fake-token-1',
  git: { name: 'Kurumi', email: 'kurumi@example.com' },
}
const connector: ConnectorConfig = {
  image: 'kurumi-connector:test',
  label: 'kurumi.agent=h.i',
  user: '501:20',
}

// 守りの引数は両方の Sandbox が同じ組み立てを共有するので、出る引数の全部を固定する。
test('the agent sandbox argv', () => {
  expect(
    dockerRunArgs(agent, turn, {
      command: 'claude',
      args: ['--x'],
      env: {},
      signal: new AbortController().signal,
    }),
  ).toMatchSnapshot()
})

test('the connector sandbox argv', () => {
  const shipped = { name: 'github', origin: 'shipped' } as const
  expect({
    run: connectorRunArgs(connector, { name: 'c1', connector: shipped, mode: 'run' }),
    declare: connectorRunArgs(connector, {
      name: 'c2',
      connector: { name: 'x', origin: 'added', digest: 'd' },
      mode: 'declare',
      mount: '/store/d',
    }),
    fetch: connectorFetchArgs(connector, {
      name: 'f1',
      source: 'left-pad@1.3.0',
      stage: '/stage-dir',
      sourceDir: '/src',
    }),
  }).toMatchSnapshot()
})
