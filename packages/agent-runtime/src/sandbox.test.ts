import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { approvalTimeout } from '@kurumi/credential-gateway/approvals'
import { Duration, Effect } from 'effect'

import { relayRunArgs } from './relay.ts'
import {
  type DockerConfig,
  agentImageTag,
  type TurnSandbox,
  dockerClientEnv,
  dockerRunArgs,
  turnNetwork,
} from './sandbox.ts'

const config: DockerConfig = {
  image: 'kurumi-agent:0123456789ab',
  relay: { name: 'kurumi-relay', port: 3128, start: Effect.void },
  caBundlePath: '/host/pki/bundle.crt',
  user: '1001:1001',
  label: 'kurumi.agent=1',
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

const spawnOptions = (env: Record<string, string | undefined> = {}) => ({
  command: 'claude',
  args: ['--output-format', 'stream-json'],
  env,
  signal: new AbortController().signal,
})

const run = (env?: Record<string, string | undefined>, c: DockerConfig = config) =>
  dockerRunArgs(c, turn, spawnOptions(env))

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

const envOf = (args: string[]) => args.filter((a, i) => args[i - 1] === '-e')

const envNamesOf = (args: string[]) => envOf(args).filter((a) => !a.includes('='))

const proxy = 'http://kurumi:fake-token-1@kurumi-relay:3128'

const hostEnv = { PATH: '/usr/bin', HOME: '/home/svc', DOCKER_HOST: 'unix:///run/docker.sock' }

const clientEnv = (env?: Record<string, string | undefined>) =>
  dockerClientEnv(config, turn, spawnOptions(env), hostEnv)

describe('dockerRunArgs', () => {
  test('carries every hardening flag of the container spec', () => {
    const args = run()
    expect(args.slice(0, 2)).toEqual(['run', '-i'])
    expect(args).toContain('--rm')
    expect(args).toContain('--init')
    expect(args).toContain('--read-only')
    expect(valueOf(args, '--name')).toBe('kurumi-turn-1')
    expect(valueOf(args, '--label')).toBe('kurumi.agent=1')
    expect(valueOf(args, '--cap-drop')).toBe('ALL')
    expect(valueOf(args, '--security-opt')).toBe('no-new-privileges')
    expect(valueOf(args, '--user')).toBe('1001:1001')
    expect(valueOf(args, '--pids-limit')).toBe('256')
    expect(valueOf(args, '--memory')).toBe('2g')
    expect(valueOf(args, '--cpus')).toBe('2')
    expect(valueOf(args, '--tmpfs')).toBe('/tmp:exec')
    expect(valueOf(args, '-w')).toBe('/work')
    expect(valueOf(args, '--network')).toBe(turnNetwork(turn))
  })

  test('caps swap at the memory limit so the limit cannot be escaped by swapping', () => {
    const args = run(undefined, { ...config, limits: { memory: '512m', cpus: '1', pids: 64 } })
    expect(valueOf(args, '--memory')).toBe('512m')
    expect(valueOf(args, '--memory-swap')).toBe(valueOf(args, '--memory'))
    expect(valueOf(args, '--pids-limit')).toBe('64')
  })

  test('mounts the session config, the workspace, the home, the read-only agent config, the read-only attachments and CA bundle and nothing else', () => {
    const args = run()
    const mounts = args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []))
    expect(mounts).toEqual([
      '/host/cfg:/cfg',
      '/host/work:/work',
      '/host/home:/home/kurumi',
      '/host/agent/config:/agent-config:ro',
      '/host/agent/attachments:/attachments:ro',
      '/host/pki/bundle.crt:/etc/kurumi/ca.pem:ro',
    ])
    expect(args.join(' ')).not.toContain('docker.sock')
  })

  test('points HOME at the mounted home without touching the docker client HOME', () => {
    expect(envOf(run())).toContain('HOME=/home/kurumi')
    expect(clientEnv({}).HOME).toBe('/home/svc')
  })

  test('puts the image first and the SDK arguments last, after the CLI command', () => {
    const args = run()
    expect(args.slice(-4)).toEqual([
      'kurumi-agent:0123456789ab',
      'claude',
      '--output-format',
      'stream-json',
    ])
  })

  test('names the container variables on the command line without their values', () => {
    const args = run({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' })
    expect(envNamesOf(args).toSorted()).toEqual([
      'BASH_MAX_TIMEOUT_MS',
      'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CONFIG_DIR',
      'GH_TOKEN',
      'GIT_AUTHOR_EMAIL',
      'GIT_AUTHOR_NAME',
      'GIT_COMMITTER_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_SSL_CAINFO',
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'NODE_EXTRA_CA_CERTS',
      'NODE_USE_ENV_PROXY',
      'REQUESTS_CA_BUNDLE',
      'SSL_CERT_FILE',
      'TZ',
      'http_proxy',
      'https_proxy',
    ])
    expect(args.join(' ')).not.toContain('fake-token-1')
  })

  test('sends every outbound request through the relay with the turn token and never names the real API', () => {
    const env = clientEnv({})
    expect([env.HTTPS_PROXY, env.HTTP_PROXY, env.https_proxy, env.http_proxy]).toEqual([
      proxy,
      proxy,
      proxy,
      proxy,
    ])
    expect(env.NODE_USE_ENV_PROXY).toBe('1')
    expect(env).not.toHaveProperty('ANTHROPIC_BASE_URL')
    expect(
      [
        env.SSL_CERT_FILE,
        env.NODE_EXTRA_CA_CERTS,
        env.GIT_SSL_CAINFO,
        env.REQUESTS_CA_BUNDLE,
      ].every((v) => v === '/etc/kurumi/ca.pem'),
    ).toBe(true)
  })

  test('gives the container only dummy credentials, the same for every turn', () => {
    const other = dockerClientEnv(
      config,
      { ...turn, token: 'fake-token-2' },
      spawnOptions({}),
      hostEnv,
    )
    expect(clientEnv({}).CLAUDE_CODE_OAUTH_TOKEN).toBe(other.CLAUDE_CODE_OAUTH_TOKEN)
    expect(clientEnv({}).GH_TOKEN).toBe(other.GH_TOKEN)
  })

  test('commits as the configured git identity', () => {
    const env = clientEnv({})
    expect([env.GIT_AUTHOR_NAME, env.GIT_COMMITTER_NAME]).toEqual(['Kurumi', 'Kurumi'])
    expect([env.GIT_AUTHOR_EMAIL, env.GIT_COMMITTER_EMAIL]).toEqual([
      'kurumi@example.com',
      'kurumi@example.com',
    ])
  })

  test('never lets a host secret reach the command line', () => {
    const joined = run({
      ANTHROPIC_API_KEY: 'sk-ant-host-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-host-secret',
    }).join(' ')
    expect(joined).not.toContain('host-secret')
    expect(
      envNamesOf(run({ ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' })),
    ).not.toContain('CLAUDE_CODE_RESUME_INTERRUPTED_TURN')
  })

  test('hands the docker client only the allowlisted environment, whatever the SDK offers', () => {
    expect(
      clientEnv({
        CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        ANTHROPIC_API_KEY: 'sk-ant-host-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-host-secret',
        CLAUDE_CODE_OAUTH_TOKEN: 'real-oauth-token',
        CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
        HOME: '/Users/someone',
        PATH: '/usr/bin',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/svc',
      DOCKER_HOST: 'unix:///run/docker.sock',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
      CLAUDE_CONFIG_DIR: '/cfg',
      CLAUDE_CODE_OAUTH_TOKEN: 'kurumi-dummy-oauth-token',
      GH_TOKEN: 'kurumi-dummy-github-token',
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NODE_USE_ENV_PROXY: '1',
      SSL_CERT_FILE: '/etc/kurumi/ca.pem',
      NODE_EXTRA_CA_CERTS: '/etc/kurumi/ca.pem',
      GIT_SSL_CAINFO: '/etc/kurumi/ca.pem',
      REQUESTS_CA_BUNDLE: '/etc/kurumi/ca.pem',
      GIT_AUTHOR_NAME: 'Kurumi',
      GIT_AUTHOR_EMAIL: 'kurumi@example.com',
      GIT_COMMITTER_NAME: 'Kurumi',
      GIT_COMMITTER_EMAIL: 'kurumi@example.com',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
      BASH_MAX_TIMEOUT_MS: '1200000',
      TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
  })

  test("dates the agent's today by the host's time zone, not UTC", () => {
    const original = process.env.TZ
    process.env.TZ = 'Asia/Tokyo'
    try {
      expect(clientEnv({}).TZ).toBe('Asia/Tokyo')
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  test('lets a Bash call outlive the approval it waits for', () => {
    expect(Number(clientEnv({}).BASH_MAX_TIMEOUT_MS)).toBeGreaterThan(
      Duration.toMillis(Duration.fromInputUnsafe(approvalTimeout)),
    )
  })

  test('omits CLAUDE_CODE_ENTRYPOINT when the SDK did not set it', () => {
    expect(clientEnv({})).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT')
    expect(envNamesOf(run({}))).not.toContain('CLAUDE_CODE_ENTRYPOINT')
  })
})

describe('relayRunArgs', () => {
  const args = relayRunArgs({
    image: 'kurumi-agent:0123456789ab',
    name: 'kurumi-relay',
    port: 3128,
    gatewayPort: 18780,
    label: 'kurumi.relay=1',
    user: '1001:1001',
  })

  test('is a secret-less container that does not forward packets between networks', () => {
    expect(args.filter((a, i) => args[i - 1] === '--sysctl')).toEqual([
      'net.ipv4.ip_forward=0',
      'net.ipv4.conf.all.forwarding=0',
    ])
    expect(valueOf(args, '--cap-drop')).toBe('ALL')
    expect(valueOf(args, '--security-opt')).toBe('no-new-privileges')
    expect(valueOf(args, '--network')).toBe('bridge')
    expect(args).toContain('--read-only')
    const flags = args.slice(0, args.indexOf('kurumi-agent:0123456789ab'))
    expect(flags).not.toContain('-e')
    expect(flags).not.toContain('-v')
  })

  test('forwards to the host gateway port and nothing else', () => {
    const script = args.at(-1) ?? ''
    expect(script).toContain("connect(18780, 'host.docker.internal')")
    expect(script).toContain(".listen(3128, '0.0.0.0'")
  })
})

const tagOf = (content: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-dockerfile-'))
  try {
    writeFileSync(join(dir, 'Dockerfile'), content)
    return agentImageTag(join(dir, 'Dockerfile'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('agentImageTag', () => {
  test('Dockerfile の中身の hash から作る', () => {
    expect(tagOf('FROM scratch\n')).toMatch(/^kurumi-agent:[0-9a-f]{12}$/)
    expect(tagOf('FROM scratch\n')).toBe(tagOf('FROM scratch\n'))
  })

  test('Dockerfile が変わるとタグも変わる', () => {
    expect(tagOf('FROM scratch\n')).not.toBe(tagOf('FROM scratch\nRUN true\n'))
  })

  test('この repo の Dockerfile のタグは暫定の本番のタグと違う', () => {
    expect(agentImageTag()).toMatch(/^kurumi-agent:[0-9a-f]{12}$/)
    expect(agentImageTag()).not.toBe('kurumi-agent:sdk-0.3.332-r2')
  })
})
