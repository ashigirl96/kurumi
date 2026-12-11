import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { agentImageTag } from './image.ts'
import { containerEnv, dockerRunArgs, type SandboxSpec } from './sandbox.ts'

const spec: Extract<SandboxSpec, { kind: 'run' }> = {
  kind: 'run',
  name: 'kurumi-abc',
  label: 'kurumi',
  agentLabel: 'kurumi.agent=a',
  sessionLabel: 'kurumi.session=s',
  image: 'kurumi-agent:x',
  user: '501:20',
  configDir: '/h/runs/abc/cfg',
  codemodeDir: '/h/tmp/runs/abc/codemode',
  actionGuide: '/h/tmp/runs/abc/kurumi-actions.md',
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

const shell: SandboxSpec = {
  kind: 'shell',
  name: 'kurumi-shell-abc',
  label: 'kurumi',
  agentLabel: 'kurumi.agent=a',
  image: 'kurumi-agent:x',
  user: '501:20',
  codemodeDir: '/h/tmp/runs/shell-abc/codemode',
  actionGuide: undefined,
  instructionsDir: '/h/etc/claude-code',
  agentHomeDir: '/h/agent',
  sessionWorkspaceDir: '/h/sessions/s/workspace',
  caBundlePath: '/h/ca/bundle.crt',
  gatewaySocketDir: '/h/runs/abc/gateway',
  proxyToken: 'turn-token',
}

const shellArgs = (changes: Partial<typeof shell> = {}) => {
  const s = { ...shell, ...changes } as SandboxSpec
  return dockerRunArgs(s, ['bash'], Object.keys(containerEnv(s)))
}

test('Shell は端末付きで bash を動かし、Run と同じ隔離と HOME と作業ディレクトリを持つ', () => {
  const args = shellArgs()
  const run = dockerRunArgs(spec, ['claude'], Object.keys(containerEnv(spec)))
  expect(args).toContain('-it')
  expect(args).toContain('--read-only')
  expect(args.slice(-2)).toEqual(['kurumi-agent:x', 'bash'])
  for (const flag of [
    '--cap-drop ALL',
    '--network none',
    '--user 501:20',
    '-w /home/kurumi/workspace',
    '-e HOME=/home/kurumi',
  ])
    expect(pairs(args)).toContain(flag)
  expect(pairs(args)).toContain('-v /h/agent:/home/kurumi')
  expect(pairs(run)).toContain('-v /h/agent:/home/kurumi')
})

test('Shell は Kurumi Home と Agent の名札だけを付け、Session の名札は付けず、会話記録と設定と Codemode の Plugin を重ねない', () => {
  const args = shellArgs()
  expect(pairs(args).filter((p) => p.startsWith('--label '))).toEqual([
    '--label kurumi',
    '--label kurumi.agent=a',
  ])
  expect(args.join(' ')).not.toContain('/cfg')
  expect(args).not.toContain('--mount')
  expect(args.join(' ')).not.toContain('image-subpath')
})

test('Run だけが、自分の Action の案内を Kurumi Instructions の同じ場所に重ね、どちらも自分の Codemode の設定を使う', () => {
  const run = pairs(dockerRunArgs(spec, ['claude'], []))
  expect(run).toContain(
    '-v /h/tmp/runs/abc/kurumi-actions.md:/etc/claude-code/.claude/rules/kurumi-actions.md:ro',
  )
  expect(run).toContain('-v /h/tmp/runs/abc/codemode:/home/kurumi/.codemode:ro')
  expect(shellArgs().join(' ')).not.toContain('kurumi-actions.md')
  expect(pairs(shellArgs())).toContain('-v /h/tmp/runs/shell-abc/codemode:/.codemode:ro')
})

test('Shell の履歴は /tmp の tmpfs に向け、Session を指定したときだけ Session Workspace を重ねる', () => {
  expect(containerEnv(shell)['HISTFILE']).toStartWith('/tmp/')
  expect(containerEnv(spec)['HISTFILE']).toBeUndefined()
  expect(pairs(shellArgs())).toContain('-v /h/sessions/s/workspace:/home/kurumi/session')
  expect(shellArgs({ sessionWorkspaceDir: undefined }).join(' ')).not.toContain(
    '/home/kurumi/session',
  )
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
