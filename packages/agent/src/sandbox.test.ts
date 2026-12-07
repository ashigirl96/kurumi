import { expect, test } from 'bun:test'

import { agentImageDir, agentImageTag } from './image.ts'
import { containerEnv, dockerRunArgs, relayRunArgs, type SandboxSpec } from './sandbox.ts'

const spec: SandboxSpec = {
  name: 'kurumi-abc',
  label: 'kurumi',
  sessionLabel: 'kurumi.session=s',
  image: 'kurumi-agent:x',
  user: '501:20',
  configDir: '/h/runs/abc/cfg',
  codemodeDir: '/h/runs/abc/codemode',
  instructionsDir: '/h/etc/claude-code',
  actionsRule: '/h/runs/abc/kurumi-actions.md',
  workDir: '/h/work',
  projectsDir: '/h/sessions/s/projects',
  homeDir: '/h/runs/abc/home',
  caBundlePath: '/h/ca/bundle.crt',
  gatewayPort: 54321,
  proxyToken: 'turn-token',
}

const pairs = (args: readonly string[]) =>
  args.flatMap((a, i) => (i > 0 ? [`${args[i - 1]} ${a}`] : []))

test('エージェントのコンテナは、実行のネットワークだけに繋ぎ、権限を落として、ルートを読み取り専用にする', () => {
  const args = dockerRunArgs(spec, ['claude', '--print'], ['HTTPS_PROXY'])
  const p = pairs(args)
  for (const expected of [
    '--network kurumi-abc',
    '--cap-drop ALL',
    '--security-opt no-new-privileges',
    '--user 501:20',
    '--label kurumi',
    '--label kurumi.session=s',
    '-v /h/ca/bundle.crt:/etc/kurumi/ca.pem:ro',
    '-v /h/runs/abc/codemode:/.codemode:ro',
    '-v /h/etc/claude-code:/etc/claude-code:ro',
    '-v /h/runs/abc/kurumi-actions.md:/etc/claude-code/.claude/rules/kurumi-actions.md:ro',
    '-v /h/work:/work',
    '-v /h/sessions/s/projects:/cfg/projects',
  ])
    expect(p).toContain(expected)
  expect(args).toContain('--read-only')
  expect(args).toContain('--rm')
  expect(args.slice(-3)).toEqual(['kurumi-agent:x', 'claude', '--print'])
})

test('値は argv に載せず、キーだけを渡す', () => {
  const env = containerEnv(spec)
  const args = dockerRunArgs(spec, ['claude'], Object.keys(env))
  expect(args.join(' ')).not.toContain('turn-token')
  expect(pairs(args)).toContain('-e HTTPS_PROXY')
})

test('コンテナの環境は、中継を経たプロキシと CA の束を指し、本物の秘密の代わりに偽の値を持つ', () => {
  const env = containerEnv(spec)
  expect(env['HTTPS_PROXY']).toBe('http://kurumi:turn-token@kurumi-abc-relay:3128')
  expect(env['SSL_CERT_FILE']).toBe('/etc/kurumi/ca.pem')
  expect(env['NO_PROXY']).toBe('localhost,127.0.0.1,::1')
  expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBe('kurumi-dummy-oauth-token')
})

test('中継は bridge に居てネットワークの間の転送を止め、ホストの Credential Gateway の port へ流す', () => {
  const args = relayRunArgs(spec)
  const p = pairs(args)
  expect(p).toContain('--name kurumi-abc-relay')
  expect(p).toContain('--network bridge')
  expect(p).toContain('--sysctl net.ipv4.ip_forward=0')
  // 中継は作業ファイルも会話記録も mount しないので、古い Agent Sandbox の確認の対象にしない
  expect(p).not.toContain('--label kurumi.session=s')
  expect(args.at(-1)).toContain("connect(54321, 'host.docker.internal')")
})

test('イメージのタグはコンテキストの中身から決まる', () => {
  expect(agentImageTag()).toMatch(/^kurumi-agent:[0-9a-f]{12}$/)
  expect(agentImageTag(agentImageDir)).toBe(agentImageTag())
})
