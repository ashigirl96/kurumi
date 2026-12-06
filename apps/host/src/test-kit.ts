import { expect } from 'bun:test'
import { join } from 'node:path'

// Host の結合試験は、利用者と同じ道筋（CLI の命令）で Kurumi Home を作ってから Host を起こす
import { harness, tokens } from '@kurumi/cli/testing'

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
export const openHarness = (...args: Parameters<typeof harness>) => (h = harness(...args))
export const closeHarness = async () => {
  await stopHosts(children.splice(0))
  h.cleanup()
}

const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal)
    return true
  } catch (e) {
    // macOS は、回収前の zombie だけが残った group に EPERM を返す（group はこの試験の uid のプロセスだけ）。
    if (e instanceof Error && 'code' in e && (e.code === 'ESRCH' || e.code === 'EPERM'))
      return false
    throw e
  }
}

// Host だけを殺すと、Host が起こした偽の Agent が残って消した後の置き場に Bun の cache を書くので、group ごと殺す。
export const stopHosts = async (hosts: readonly Bun.Subprocess[]) => {
  for (const c of hosts) signalGroup(c.pid, 'SIGKILL')
  await until('hosts and their children exited', () => !hosts.some((c) => signalGroup(c.pid, 0)))
}

const fixture = join(import.meta.dir, 'fixtures/start-host.ts')

export const register = async (
  slackApp: string,
  identity: { teamId: string; botId: string },
  run: typeof h.run = h.run,
) => {
  h.slack.identity.teamId = identity.teamId
  h.slack.identity.botId = identity.botId
  expect(
    (
      await run(
        ['connection', 'add', slackApp, '--from', 'slack-app', '--yes'],
        [tokens.app, tokens.bot],
      )
    ).code,
  ).toBe(0)
}

export const addConnections = async (run: typeof h.run = h.run) => {
  await run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
}

const assignConnections = async (agent: string, run: typeof h.run = h.run) => {
  for (const name of ['claude', 'gh'])
    expect(
      (await run(['assignment', 'add', name, '--agent', agent, '--cli', '--allow'])).code,
    ).toBe(0)
}

export const setupBase = async () => {
  await addConnections()
  await register('app-a', { teamId: 'T1', botId: 'B1' })
  await register('app-b', { teamId: 'T1', botId: 'B2' })
}

export const createHome = async (app = 'app-a') => {
  if (h.origin.kind === 'release') await h.createDb()
  else await h.run(['migrate'])
  await configureHome(app)
}

export const configureAgent = async (agent: string, app?: string, run: typeof h.run = h.run) => {
  const result = await run([
    'agent',
    'set',
    '--agent',
    agent,
    '--model',
    'opus',
    '--git-name',
    'Kurumi',
    '--git-email',
    'k@example.com',
    ...(app ? ['--slack-app', app] : []),
  ])
  await assignConnections(agent, run)
  return result
}

export const configureHome = async (app: string, run: typeof h.run = h.run) => {
  await configureAgent('kurumi', app, run)
  await run(['set', '--slack-user', 'U1'])
}

const hostConfig = () => ({ origin: h.origin, places: h.places, homePath: h.home })

export const start = (options: { config?: object } = {}) => {
  const child = Bun.spawn(['bun', fixture, JSON.stringify(options.config ?? hostConfig())], {
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  children.push(child)
  return child
}

export const ready = async (child: (typeof children)[number]) => {
  const { value } = await child.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toContain('ready')
}

export const stderrOf = (child: (typeof children)[number]) => new Response(child.stderr).text()

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')

export const serveHost = (
  script: 'reply' | 'parked' = 'reply',
  extra: {
    steps?: unknown[][]
    upstreams?: Record<string, string>
    schedule?: { clockFile: string; intervalMs: number }
    root?: string
  } = {},
  config: object = hostConfig(),
) => {
  const child = Bun.spawn(
    ['bun', serveFixture, JSON.stringify(config), h.slack.apiBase, script, JSON.stringify(extra)],
    { stdout: 'pipe', stderr: 'pipe', detached: true },
  )
  children.push(child)
  return child
}

export const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

export const dm = (id: string, conversation: string, ts: string, user = 'U1') => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: conversation,
      channel_type: 'im',
      ts,
      text: 'やあ',
      user,
    },
  },
})
