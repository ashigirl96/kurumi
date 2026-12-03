import { expect } from 'bun:test'
import { join } from 'node:path'

import { harness, tokens } from './cli-harness.ts'

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
export const openHarness = (...args: Parameters<typeof harness>) => (h = harness(...args))
export const closeHarness = () => {
  for (const c of children.splice(0)) c.kill()
  h.cleanup()
}

const fixture = join(import.meta.dir, 'fixtures/start-host.ts')

export const register = async (slackApp: string, identity: { teamId: string; botId: string }) => {
  h.slack.identity.teamId = identity.teamId
  h.slack.identity.botId = identity.botId
  expect(
    (
      await h.run(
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

export const assignConnections = async (
  instance: string,
  agent: string,
  run: typeof h.run = h.run,
) => {
  for (const name of ['claude', 'gh'])
    expect(
      (await run(['assignment', 'add', instance, name, '--agent', agent, '--cli', '--allow'])).code,
    ).toBe(0)
}

export const setupBase = async () => {
  await addConnections()
  await register('app-a', { teamId: 'T1', botId: 'B1' })
  await register('app-b', { teamId: 'T1', botId: 'B2' })
}

export const createInstance = async (name: string, app = 'app-a') => {
  await h.run(['instance', 'create', name])
  await configureInstance(name, app)
}

export const configureAgent = async (instance: string, agent: string, app?: string) => {
  const result = await h.run([
    'agent',
    'set',
    instance,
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
  await assignConnections(instance, agent)
  return result
}

export const configureInstance = async (name: string, app: string) => {
  await configureAgent(name, 'kurumi', app)
  await h.run(['instance', 'set', name, '--slack-user', 'U1'])
}

export const hostConfig = () => ({ origin: h.origin, places: h.places, homePath: h.home })

export const start = (instance: string, options: { config?: object } = {}) => {
  const child = Bun.spawn(
    ['bun', fixture, JSON.stringify(options.config ?? hostConfig()), instance],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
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
  instance: string,
  script: 'reply' | 'parked' = 'reply',
  extra: { steps?: unknown[][]; upstreams?: Record<string, string> } = {},
  config: object = hostConfig(),
) => {
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify(config),
      instance,
      h.slack.apiBase,
      script,
      JSON.stringify(extra),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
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

export const dm = (id: string, conversation: string, ts: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: conversation,
      channel_type: 'im',
      ts,
      text: 'やあ',
      user: 'U1',
    },
  },
})
