import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { lockSupported } from '@kurumi/home/lock'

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

const turnStates = (agent: string) =>
  query(
    `select t.state from turns t join sessions s on s.id = t.session_id join conversations c on c.id = s.conversation_id where c.agent = '${agent}' order by t.id`,
  ).map((r) => r.state)

const sandboxRoot = () => join(dirname(h.home), 'fake-sandbox')
const releaseParkedTurns = () => {
  for (const turn of readdirSync(sandboxRoot()))
    writeFileSync(join(sandboxRoot(), turn, 'hold.go'), '')
}

const startHost = async (script: 'reply' | 'parked') => {
  await addConnections()
  await register('app-a', { teamId: 'T1', botId: 'B1' })
  await h.run(['migrate'])
  await configureHome('app-a')
  expect((await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])).code).toBe(0)
  serveHost(script, { root: sandboxRoot() })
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

  test('removing one of two agents leaves the other receiving and answering', async () => {
    await startHost('reply')
    expect((await h.run(['agent', 'create', 'second'])).code).toBe(0)
    await until('second connected', () => h.slack.openConnections() === 2)
    expect((await h.run(['agent', 'create', 'third'])).code).toBe(0)
    await until('third connected', () => h.slack.openConnections() === 3)
    const [second, third] = [...h.slack.apps.values()]

    expect((await h.run(['agent', 'remove', 'second', '--yes'])).code).toBe(0)
    await until('second socket closed', () => h.slack.openConnections() === 2)
    expect(second!.deleted).toBe(true)

    h.slack.send(dm('e1', 'D-THIRD', '1.1'), third!.appTokens[0])
    await until('third replied', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ token: third!.botToken, channel: 'D-THIRD' })
  })

  test('a created agent downloads a file attached to its DM with its own bot token', async () => {
    await startHost('reply')
    expect((await h.run(['agent', 'create', 'second'])).code).toBe(0)
    await until('second connected', () => h.slack.openConnections() === 2)
    h.slack.files.set('F1', { name: 'a.txt', mimetype: 'text/plain', content: 'hello' })

    const app = liveApp()
    const event = dm('e1', 'D-SECOND', '1.1')
    h.slack.send(
      {
        ...event,
        payload: {
          event: {
            ...event.payload.event,
            subtype: 'file_share',
            files: [{ id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 5 }],
          },
        },
      },
      app.appTokens[0],
    )
    await until('second replied', () => h.slack.posts.length === 1)
    expect(h.slack.downloads).toEqual([{ id: 'F1', token: app.botToken }])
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
    // 新しいターンの偽の CLI が合図の置き場を作る前に放しても届かないので、終わるまで放し直す。
    await until('new turn ended', () => {
      releaseParkedTurns()
      return turnStates('second').every((s) => s === 'completed' || s === 'interrupted')
    })
    expect(turnStates('second')).toEqual(['completed'])
  })
})
