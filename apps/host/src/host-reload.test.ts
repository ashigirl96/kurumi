import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { lockSupported, release, tryLock } from '@kurumi/home/lock'
import { slackLockPath } from '@kurumi/home/paths'

import {
  addConnections,
  closeHarness,
  configureAgent,
  dm,
  openHarness,
  serveHost,
  until,
} from './host-test-kit.ts'
import { diffAgents } from './running-agents.ts'
import type { AgentSettings, WantedAgents } from './startup.ts'

// Host は Agent の追加・削除を 1 秒ごとに読み直すので、それを何度も待つ試験は既定の 5 秒を超えることがある。
setDefaultTimeout(20_000)

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

const query = (sql: string) => {
  const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>(sql).all()
  } finally {
    db.close()
  }
}

const turnsOf = () =>
  query(
    'select c.agent, t.state from turns t join sessions s on s.id = t.session_id join conversations c on c.id = s.conversation_id order by c.agent',
  )

type Logged = { event: string; agent?: string; reason?: string; running?: boolean }

/** Host の標準出力を、動いている間に読み進める */
const watchLogs = (host: ReturnType<typeof serveHost>) => {
  const logged: Logged[] = []
  void (async () => {
    let rest = ''
    for await (const chunk of host.stdout) {
      rest += new TextDecoder().decode(chunk)
      const lines = rest.split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines)
        try {
          logged.push(JSON.parse(line))
        } catch {}
    }
  })()
  return (event: string, agent: string) =>
    logged.filter((l) => l.event === event && l.agent === agent)
}

const addApp = async (name: string, botId: string) => {
  h.slack.identity.botId = botId
  const added = await h.run(
    ['connection', 'add', name, '--from', 'slack-app', '--yes'],
    [`xapp-${name}`, `xoxb-${name}`],
  )
  expect(added.code).toBe(0)
}

/** 'kurumi' が app-a で動いている Host を起こす */
const startHost = async (script: 'reply' | 'parked' = 'reply') => {
  await addConnections()
  await addApp('app-a', 'B1')
  await h.run(['migrate'])
  await configureAgent('kurumi', 'app-a')
  await h.run(['set', '--slack-user', 'U1'])
  const host = serveHost(script)
  const logs = watchLogs(host)
  await until('kurumi connected', () => h.slack.openConnections() === 1)
  return { host, logs }
}

const wait = (what: string, condition: () => boolean) => until(what, condition)

describe.skipIf(!lockSupported)('a running host follows the agents in the DB', () => {
  test('an agent added with its own Slack app answers there, with no restart', async () => {
    await startHost()
    await addApp('app-work', 'B2')
    await configureAgent('work', 'app-work')
    await wait('work connected', () => h.slack.openConnections() === 2)

    h.slack.send(dm('e1', 'D-WORK', '1.1'), 'xapp-app-work')
    await wait('work replied', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({
      token: 'xoxb-app-work',
      channel: 'D-WORK',
      text: '返事',
    })
    expect(query('select distinct c.agent from conversations c')).toEqual([{ agent: 'work' }])
  })

  test('an agent whose Slack app is taken off stops its turn and closes its socket, and the others keep running', async () => {
    await startHost('parked')
    await addApp('app-work', 'B2')
    await configureAgent('work', 'app-work')
    await wait('work connected', () => h.slack.openConnections() === 2)
    h.slack.send(dm('e1', 'D-KURUMI', '1.1'), 'xapp-app-a')
    h.slack.send(dm('e2', 'D-WORK', '1.1'), 'xapp-app-work')
    await wait('both turns running', () => turnsOf().length === 2)

    await h.run(['agent', 'set', '--agent', 'work', '--no-slack-app'])
    await wait('work socket closed', () => h.slack.openConnections() === 1)
    await wait('work turn stopped', () => turnsOf().some((t) => t.state === 'interrupted'))
    await wait('interrupt notice posted', () => h.slack.posts.length > 0)
    expect(turnsOf()).toEqual([
      { agent: 'kurumi', state: 'running' },
      { agent: 'work', state: 'interrupted' },
    ])
    expect(h.slack.posts.map((p) => [p.token, p.channel, p.text])).toEqual([
      ['xoxb-app-work', 'D-WORK', '作業を中断しました。'],
    ])

    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'app-work'])
    await wait('work connected again', () => h.slack.openConnections() === 2)
    expect(turnsOf()[0]).toEqual({ agent: 'kurumi', state: 'running' })
  })

  test('an agent moved to another Slack app leaves the old socket and answers on the new one', async () => {
    await startHost()
    await addApp('app-work', 'B2')
    await addApp('app-work2', 'B3')
    await configureAgent('work', 'app-work')
    await wait('work connected', () => h.slack.openConnections() === 2)

    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'app-work2'])
    await wait('work on the new app', () => h.slack.connections() === 3)
    await wait('old socket closed', () => h.slack.openConnections() === 2)

    h.slack.send(dm('e1', 'D-WORK', '1.1'), 'xapp-app-work2')
    await wait('replied', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ token: 'xoxb-app-work2', channel: 'D-WORK' })
  })

  test('an agent that does not meet the startup checks is logged once per reason, does not stop the host, and runs when it does', async () => {
    const { host, logs } = await startHost()
    await addApp('app-work', 'B2')
    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'app-work'])
    await wait('no git name logged', () => logs('agent-rejected', 'work').length === 1)
    expect(logs('agent-rejected', 'work')[0]).toMatchObject({
      reason: 'agent work has no git name or email; set them with kurumi agent set',
      running: false,
    })

    await h.run([
      'agent',
      'set',
      '--agent',
      'work',
      '--git-name',
      'Kurumi',
      '--git-email',
      'k@example.com',
    ])
    await wait('no model logged', () => logs('agent-rejected', 'work').length === 2)
    expect(logs('agent-rejected', 'work')[1]!.reason).toContain('exactly one model connection')
    expect(h.slack.openConnections()).toBe(1)
    expect(host.exitCode).toBeNull()

    for (const name of ['claude', 'gh'])
      await h.run(['assignment', 'add', name, '--agent', 'work', '--cli', '--allow'])
    await wait('work connected', () => h.slack.openConnections() === 2)
    expect(logs('agent-rejected', 'work')).toHaveLength(2)
  })

  test('an agent whose Slack app another host holds is logged, and runs once the app is free', async () => {
    const { logs } = await startHost()
    await addApp('app-work', 'B2')
    const lock = slackLockPath(h.places.locks, 'T1-B2')
    mkdirSync(dirname(lock), { recursive: true })
    const held = tryLock(lock)!
    await configureAgent('work', 'app-work')
    await wait('lock refusal logged', () => logs('agent-rejected', 'work').length === 1)
    expect(logs('agent-rejected', 'work')[0]!.reason).toBe(
      'Slack app app-work is already used by another running host',
    )
    expect(h.slack.openConnections()).toBe(1)

    release(held)
    await wait('work connected', () => h.slack.openConnections() === 2)
  })

  test('a running agent that stops meeting the checks keeps running, so changing its model connection does not stop its turns', async () => {
    const { logs } = await startHost()
    await addApp('app-work', 'B2')
    await configureAgent('work', 'app-work')
    await wait('work connected', () => h.slack.openConnections() === 2)

    await h.run(['assignment', 'remove', 'claude', '--agent', 'work'])
    await wait('rejected logged', () => logs('agent-rejected', 'work').length === 1)
    expect(logs('agent-rejected', 'work')[0]).toMatchObject({ running: true })
    expect(logs('agent-stopped', 'work')).toEqual([])
    expect(h.slack.openConnections()).toBe(2)

    await h.run(['assignment', 'add', 'claude', '--agent', 'work', '--cli', '--allow'])
    h.slack.send(dm('e1', 'D-WORK', '1.1'), 'xapp-app-work')
    await wait('work replied', () => h.slack.posts.length === 1)
    expect(h.slack.connections()).toBe(2)
  })
})

const settings = (name: string, slackApp: string, model?: string): AgentSettings => ({
  name,
  model,
  git: { name: 'Kurumi', email: 'k@example.com' },
  slackApp,
})
const wanted = (
  runnable: AgentSettings[],
  extra: { apps?: [string, string][]; rejected?: [string, string][] } = {},
): WantedAgents => ({
  apps: new Map([
    ...runnable.map((a): [string, string] => [a.name, a.slackApp]),
    ...(extra.apps ?? []),
  ]),
  runnable,
  rejected: new Map(extra.rejected),
})
const running = (...agents: AgentSettings[]) =>
  new Map(agents.map((a) => [a.name, { settings: a }]))

describe('diffAgents', () => {
  test('starts agents that are wanted and not running, and stops running agents that lost their app', () => {
    expect(
      diffAgents(
        running(settings('a', 'app-a'), settings('b', 'app-b')),
        wanted([settings('a', 'app-a'), settings('c', 'app-c')]),
      ),
    ).toEqual({ stop: ['b'], refresh: [], start: [settings('c', 'app-c')] })
  })

  test('restarts an agent moved to another app, and only refreshes one whose model changed', () => {
    expect(
      diffAgents(
        running(settings('a', 'app-a'), settings('b', 'app-b', 'opus')),
        wanted([settings('a', 'app-moved'), settings('b', 'app-b', 'sonnet')]),
      ),
    ).toEqual({
      stop: ['a'],
      refresh: [settings('b', 'app-b', 'sonnet')],
      start: [settings('a', 'app-moved')],
    })
  })

  test('keeps a running agent that has its app but fails the checks, and stops one moved to an app that fails them', () => {
    const current = running(settings('a', 'app-a'), settings('b', 'app-b'))
    expect(
      diffAgents(
        current,
        wanted([], {
          apps: [
            ['a', 'app-a'],
            ['b', 'app-moved'],
          ],
          rejected: [
            ['a', 'no model'],
            ['b', 'no model'],
          ],
        }),
      ),
    ).toEqual({ stop: ['b'], refresh: [], start: [] })
  })
})
