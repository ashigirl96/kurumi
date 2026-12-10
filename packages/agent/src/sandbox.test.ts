import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { agentImageTag } from './image.ts'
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
  agentHomeDir: '/h/agent',
  sessionWorkspaceDir: '/h/sessions/s/workspace',
  projectsDir: '/h/sessions/s/projects',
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

test('イメージのタグはコンテキストの中身と名前から決まり、置き場所には依らない', () => {
  const dirs: string[] = []
  const context = (top: string, nested: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'kurumi-image-tag-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'etc'))
    writeFileSync(join(dir, 'Dockerfile'), top)
    writeFileSync(join(dir, 'etc', 'a.json'), nested)
    return dir
  }
  try {
    const base = context('FROM x', '{}')
    const tag = agentImageTag(base)
    expect(tag).toMatch(/^kurumi-agent:[0-9a-f]{12}$/)
    expect(agentImageTag(context('FROM x', '{}'))).toBe(tag)
    expect(agentImageTag(context('FROM y', '{}'))).not.toBe(tag)
    expect(agentImageTag(context('FROM x', '[]'))).not.toBe(tag)
    renameSync(join(base, 'etc', 'a.json'), join(base, 'etc', 'b.json'))
    expect(agentImageTag(base)).not.toBe(tag)
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
})
