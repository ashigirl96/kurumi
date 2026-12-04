import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import {
  addConnections,
  closeHarness,
  configureHome,
  dm,
  openHarness,
  register,
  serveHost,
  until,
} from './host-test-kit.ts'
import { lockSupported } from './lock.ts'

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

const turnStates = (agent: string) =>
  query(
    `select t.state from turns t join sessions s on s.id = t.session_id join conversations c on c.id = s.conversation_id where c.agent = '${agent}' order by t.id`,
  ).map((r) => r.state)

const startHost = async (script: 'reply' | 'parked') => {
  await addConnections()
  await register('app-a', { teamId: 'T1', botId: 'B1' })
  await h.run(['migrate'])
  await configureHome('app-a')
  expect((await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])).code).toBe(0)
  serveHost(script)
  await until('kurumi connected', () => h.slack.openConnections() === 1)
}

const liveApp = () => [...h.slack.apps.values()].find((a) => !a.deleted)!

describe.skipIf(!lockSupported)('agent create and remove against a running host', () => {
  test('a created agent answers on its own app with no restart, and a removed agent closes its socket', async () => {
    await startHost('reply')
    const created = await h.run(['agent', 'create', 'second'])
    expect(created.code).toBe(0)
    expect(created.out).toContain('a running Host picks this up within a few seconds')
    await until('second connected', () => h.slack.openConnections() === 2)

    const app = liveApp()
    h.slack.send(dm('e1', 'D-SECOND', '1.1'), app.appTokens[0])
    await until('second replied', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ token: app.botToken, channel: 'D-SECOND' })

    expect((await h.run(['agent', 'remove', 'second', '--yes'])).code).toBe(0)
    await until('second socket closed', () => h.slack.openConnections() === 1)
    expect(app.deleted).toBe(true)
  })

  test('removing an agent and creating one of the same name at once does not let the old stop hit the new first turn', async () => {
    await startHost('parked')
    expect((await h.run(['agent', 'create', 'second'])).code).toBe(0)
    await until('second connected', () => h.slack.openConnections() === 2)
    h.slack.send(dm('e1', 'D-SECOND', '1.1'), liveApp().appTokens[0])
    await until('first turn running', () => turnStates('second').length === 1)

    expect((await h.run(['agent', 'remove', 'second', '--yes'])).code).toBe(0)
    expect((await h.run(['agent', 'create', 'second'])).code).toBe(0)
    await until(
      'second moved to the new app',
      () => h.slack.connections() === 3 && h.slack.openConnections() === 2,
    )
    h.slack.send(dm('e2', 'D-SECOND', '2.1'), liveApp().appTokens[0])
    await until('new turn running', () => turnStates('second').length === 1)
    await until(
      'no stop request is left',
      () => query('select id from control_requests where handled_at is null').length === 0,
    )
    await Bun.sleep(200)
    expect(turnStates('second')).toEqual(['running'])
  }, 20_000)
})
