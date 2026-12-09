import { expect, test } from 'bun:test'

import { agentImageDir, agentImageTag } from './image.ts'
import { containerEnv, dockerRunArgs, type SandboxSpec } from './sandbox.ts'

const spec: SandboxSpec = {
  name: 'kurumi-abc',
  label: 'kurumi',
  sessionLabel: 'kurumi.session=s',
  image: 'kurumi-agent:x',
  user: '501:20',
  configDir: '/h/runs/abc/cfg',
  codemodeDir: '/h/etc/codemode',
  instructionsDir: '/h/etc/claude-code',
  workDir: '/h/work',
  projectsDir: '/h/sessions/s/projects',
  homeDir: '/h/runs/abc/home',
  caBundlePath: '/h/ca/bundle.crt',
  gatewaySocketDir: '/h/runs/abc/gateway',
  proxyToken: 'turn-token',
}

const pairs = (args: readonly string[]) =>
  args.flatMap((a, i) => (i > 0 ? [`${args[i - 1]} ${a}`] : []))

test('値は argv に載せず、キーだけを渡す', () => {
  const env = containerEnv(spec)
  const args = dockerRunArgs(spec, ['claude'], Object.keys(env))
  expect(args.join(' ')).not.toContain('turn-token')
  expect(pairs(args)).toContain('-e HTTPS_PROXY')
})

test('コンテナの環境は、入口が待つ 127.0.0.1 のプロキシと CA の束を指し、本物の秘密の代わりに偽の値を持つ', () => {
  const env = containerEnv(spec)
  expect(env['HTTPS_PROXY']).toBe('http://kurumi:turn-token@127.0.0.1:3128')
  expect(env['SSL_CERT_FILE']).toBe('/etc/kurumi/ca.pem')
  expect(env['NO_PROXY']).toBe('localhost,127.0.0.1,::1')
  expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBe('kurumi-dummy-oauth-token')
})

test('イメージのタグはコンテキストの中身から決まる', () => {
  expect(agentImageTag()).toMatch(/^kurumi-agent:[0-9a-f]{12}$/)
  expect(agentImageTag(agentImageDir)).toBe(agentImageTag())
})
