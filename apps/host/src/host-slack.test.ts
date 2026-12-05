import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { lockSupported } from '@kurumi/home/lock'

import { tokens } from './cli-harness.ts'
import {
  addConnections,
  closeHarness,
  configureAgent,
  createHome,
  dm,
  openHarness,
  serveHost,
  setupBase,
  until,
} from './host-test-kit.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

const inChannel = (id: string, user: string, text: string, threadTs?: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      ts: id,
      ...(threadTs && { thread_ts: threadTs }),
      text,
      user,
    },
  },
})

const mention = (id: string, user: string, threadTs?: string) =>
  inChannel(id, user, `<@${h.slack.identity.botUserId}> 手伝って`, threadTs)

const joined = (id: string, user: string, inviter?: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'member_joined_channel',
      user,
      channel: 'C1',
      channel_type: 'C',
      team: 'T1',
      ...(inviter && { inviter }),
    },
  },
})

const botJoined = (id: string, inviter?: string) => joined(id, h.slack.identity.botUserId, inviter)

const acked = (id: string) => h.slack.acks.some((a) => a.envelope_id === id)

const repliesInChannel = () => h.slack.posts.filter((p) => p.channel === 'C1')

const requestPost = () =>
  h.slack.posts.find((p) => p.blocks?.some((b) => JSON.stringify(b).includes('access:')))

const pressAccess = (actionId: string, user = 'U1') => {
  const post = requestPost()!
  const value = /"value":"(\d+)"/.exec(JSON.stringify(post.blocks))![1]!
  h.slack.sendAction({ user, actionId, value, channel: post.channel, messageTs: post.ts })
}

const query = (sql: string) => {
  const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>(sql).all()
  } finally {
    db.close()
  }
}

describe.skipIf(!lockSupported)('host with Slack', () => {
  test('two agents receive on their own Slack apps at the same time and reply through them', async () => {
    await addConnections()
    for (const [agent, botId] of [
      ['personal', 'B1'],
      ['work', 'B2'],
    ] as const) {
      h.slack.identity.botId = botId
      await h.run(
        ['connection', 'add', `app-${agent}`, '--from', 'slack-app', '--yes'],
        [`xapp-${agent}`, `xoxb-${agent}`],
      )
    }
    await h.run(['migrate'])
    await configureAgent('kurumi', 'app-personal')
    await configureAgent('work', 'app-work')
    await h.run(['set', '--slack-user', 'U1'])

    const host = serveHost()
    await until('both apps connected', () => h.slack.openConnections() === 2)
    h.slack.send(dm('e1', 'D-PERSONAL', '1.1'), 'xapp-personal')
    h.slack.send(dm('e2', 'D-WORK', '1.1'), 'xapp-work')
    await until('both replied', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => `${p.token} ${p.channel} ${p.text}`).toSorted()).toEqual([
      'xoxb-personal D-PERSONAL 返事',
      'xoxb-work D-WORK 返事',
    ])
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(
      db
        .query(
          'select c.agent, c.room from sessions s join conversations c on c.id = s.conversation_id order by c.agent',
        )
        .all(),
    ).toEqual([
      { agent: 'kurumi', room: 'D-PERSONAL' },
      { agent: 'work', room: 'D-WORK' },
    ])
    db.close()
    host.kill()
    const logs = (await new Response(host.stdout).text()).split('\n').filter(Boolean)
    expect(
      logs
        .map((l) => JSON.parse(l))
        .filter((l) => l.event === 'slack-app')
        .map((l) => `${l.agent} ${l.botUserId}`)
        .toSorted(),
    ).toEqual(['kurumi UBOT1', 'work UBOT1'])
  })

  test('a file attached to a DM is downloaded from the Slack API host, and the bot token never follows a redirect elsewhere', async () => {
    await setupBase()
    await createHome()
    const outside: string[] = []
    const elsewhere = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        outside.push(request.headers.get('authorization') ?? '')
        return new Response('stolen')
      },
    })
    h.slack.files.set('F1', { name: 'a.txt', mimetype: 'text/plain', content: 'hello' })
    h.slack.files.set('F2', { name: 'b.txt', mimetype: 'text/plain', content: 'moved' })
    h.slack.fileRedirects.set('F2', `http://127.0.0.1:${elsewhere.port}/b.txt`)
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    const event = dm('e1', 'D1', '1.1')
    h.slack.send({
      ...event,
      payload: {
        event: {
          ...event.payload.event,
          subtype: 'file_share',
          files: [
            { id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 5 },
            { id: 'F2', name: 'b.txt', mimetype: 'text/plain', size: 5 },
          ],
        },
      },
    })
    await until('replied', () => h.slack.posts.length === 1)

    expect(query('select attachments from inbound_messages')).toEqual([
      {
        attachments: JSON.stringify([
          { name: 'a.txt', type: 'text/plain', ref: 'F1', size: 5 },
          { name: 'b.txt', type: 'text/plain', ref: 'F2', size: 5 },
        ]),
      },
    ])
    expect(h.slack.downloads.map((d) => d.id).toSorted()).toEqual(['F1', 'F2'])
    expect(outside).toEqual([])
    host.kill()
    await elsewhere.stop(true)
  })

  test('access set takes effect from the next message without a restart', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'U1'))
    await until('requested', () => requestPost() !== undefined)

    const set = await h.run([
      'access',
      'set',
      '--agent',
      'kurumi',
      '--conversation',
      'C1',
      '--access',
      'everyone',
    ])
    expect(set.code).toBe(0)
    expect((await h.run(['access', 'list'])).out).toBe('kurumi\tC1\teveryone')

    h.slack.send(mention('1.3', 'UOTHER'))
    await until('replied', () => repliesInChannel().length === 1)
    expect(repliesInChannel()[0]).toMatchObject({ channel: 'C1', text: '返事' })
    host.kill()
  })

  test('a mention without access posts one request to the DM, a second mention adds none, only the user can answer, and Allow only me answers in the thread once', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'U1'))
    await until('requested', () => requestPost() !== undefined)
    const post = requestPost()!
    expect(post).toMatchObject({ channel: 'D1', token: tokens.bot })
    expect(
      JSON.stringify(post.blocks!.find((b) => b.type === 'actions')).match(/access:\w+/g),
    ).toEqual(['access:deny', 'access:everyone', 'access:user'])
    expect(JSON.stringify(post.blocks)).toContain('<#C1>')
    expect(JSON.stringify(post.blocks)).toContain('<@U1>')

    h.slack.send(mention('1.2', 'UOTHER'))
    pressAccess('access:deny', 'UOTHER')
    pressAccess('access:user')
    await until('replied', () => repliesInChannel().length === 1)
    expect(repliesInChannel()[0]).toMatchObject({ channel: 'C1', thread_ts: '1.1', text: '返事' })
    await until('request updated', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]).toMatchObject({ channel: 'D1', ts: post.ts, token: tokens.bot })
    expect(h.slack.updates[0]!.blocks!.some((b) => b.type === 'actions')).toBe(false)
    expect(h.slack.updates[0]!.text).toContain('許しました')

    pressAccess('access:everyone')
    await until('updated again', () => h.slack.updates.length === 2)
    expect(h.slack.updates[1]!.text).toBe(h.slack.updates[0]!.text)
    expect(repliesInChannel()).toHaveLength(1)
    expect(h.slack.posts.filter((p) => p.channel === 'D1')).toHaveLength(1)
    expect(query('select answer, answered_by from access_requests')).toEqual([
      { answer: 'user', answered_by: 'U1' },
    ])
    host.kill()
  })

  test('Allow only me for a mention from someone outside the access keeps the message and does not answer it', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'UOTHER'))
    await until('requested', () => requestPost() !== undefined)
    pressAccess('access:user')
    await until('request updated', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]!.text).toContain('利用許可の外')
    expect(query('select access from conversations')).toEqual([{ access: 'user' }])
    expect(query('select count(*) as n from turns')).toEqual([{ n: 0 }])
    expect(query('select wakes from inbound_messages')).toEqual([{ wakes: 0 }])
    expect(repliesInChannel()).toEqual([])
    host.kill()
  })

  test('allowing a mention inside a thread answers in that thread and keeps the thread messages before it', async () => {
    await setupBase()
    await createHome()
    h.slack.threads.set('C1:1.0', [
      { ts: '1.0', user: 'UOTHER', text: '根の発言' },
      { ts: '1.1', user: 'U1', text: `<@${h.slack.identity.botUserId}> 手伝って` },
    ])
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'U1', '1.0'))
    await until('requested', () => requestPost() !== undefined)
    pressAccess('access:user')
    await until('replied', () => repliesInChannel().length === 1)
    expect(repliesInChannel()[0]).toMatchObject({ channel: 'C1', thread_ts: '1.0' })
    expect(
      query(
        "select i.platform_message_id as id, i.wakes from inbound_messages i join conversations c on c.id = i.conversation_id where c.thread_root = '1.0' order by i.id",
      ),
    ).toEqual([
      { id: '1.0', wakes: 0 },
      { id: '1.1', wakes: 1 },
    ])
    host.kill()
  })

  test('a request survives a restart of the host, and a refused room opens a new request on the next mention', async () => {
    await setupBase()
    await createHome()
    const first = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(mention('1.1', 'U1'))
    await until('requested', () => requestPost() !== undefined)
    first.kill(9)
    await first.exited

    const second = serveHost()
    await until('reconnected', () => h.slack.openConnections() === 1)
    pressAccess('access:deny')
    await until('request updated', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]!.text).toContain('断りました')
    expect(repliesInChannel()).toEqual([])

    h.slack.send(mention('2.1', 'U1'))
    await until('second request', () => query('select id from access_requests').length === 2)
    second.kill()
  })

  test('a request survives a restart of the host and is answered in the original thread after the restart', async () => {
    await setupBase()
    await createHome()
    const first = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(mention('1.1', 'U1'))
    await until('requested', () => requestPost() !== undefined)
    first.kill(9)
    await first.exited

    serveHost()
    await until('reconnected', () => h.slack.openConnections() === 1)
    pressAccess('access:user')
    await until('replied', () => repliesInChannel().length === 1)
    expect(repliesInChannel()[0]).toMatchObject({ channel: 'C1', thread_ts: '1.1' })
  })

  test('a request whose DM post failed is posted when the host starts again', async () => {
    await setupBase()
    await createHome()
    h.slack.notInChannel.add('U1')
    const first = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(mention('1.1', 'U1'))
    await until('held', () => query('select id from access_requests').length === 1)
    first.kill(9)
    await first.exited

    h.slack.notInChannel.delete('U1')
    serveHost()
    await until('posted at startup', () => requestPost() !== undefined)
    expect(requestPost()).toMatchObject({ channel: 'D1' })
  })

  test('the bot joining a channel posts one request to the DM with the channel and who added it, and someone else joining posts none', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(joined('j.0', 'UOTHER', 'U1'))
    await until('acked', () => acked('j.0'))
    expect(query('select id from access_requests')).toEqual([])

    h.slack.send(botJoined('j.1', 'UOTHER'))
    await until('requested', () => requestPost() !== undefined)
    const post = requestPost()!
    expect(post).toMatchObject({ channel: 'D1', token: tokens.bot })
    expect(JSON.stringify(post.blocks)).toContain('<#C1>')
    expect(JSON.stringify(post.blocks)).toContain('*加えた人* <@UOTHER>')
    expect(
      JSON.stringify(post.blocks!.find((b) => b.type === 'actions')).match(/access:\w+/g),
    ).toEqual(['access:deny', 'access:everyone', 'access:user'])
    expect(h.slack.posts.filter((p) => p.channel === 'D1')).toHaveLength(1)
    host.kill()
  })

  test.each(['access:user', 'access:everyone'])(
    'the bot joining a conversation that waits for an answer, or that is allowed by %s, posts no request',
    async (answer) => {
      await setupBase()
      await createHome()
      const host = serveHost()
      await until('connected', () => h.slack.openConnections() === 1)

      h.slack.send(mention('1.1', 'U1'))
      await until('requested', () => requestPost() !== undefined)
      h.slack.send(botJoined('j.1', 'U1'))
      await until('acked', () => acked('j.1'))
      expect(query('select id from access_requests')).toHaveLength(1)

      pressAccess(answer)
      await until('replied', () => repliesInChannel().length === 1)
      h.slack.send(botJoined('j.2', 'U1'))
      await until('acked again', () => acked('j.2'))
      expect(query('select id from access_requests')).toHaveLength(1)
      expect(h.slack.posts.filter((p) => p.channel === 'D1')).toHaveLength(1)
      host.kill()
    },
  )

  test('after a refusal, adding the bot again posts a new request, and a request without an inviter shows 不明', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(botJoined('j.1'))
    await until('requested', () => requestPost() !== undefined)
    expect(JSON.stringify(requestPost()!.blocks)).toContain('*加えた人* 不明')
    pressAccess('access:deny')
    await until('request updated', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]!.text).toContain('断りました')

    h.slack.send(botJoined('j.2', 'UOTHER'))
    await until(
      'second request',
      () => h.slack.posts.filter((p) => p.channel === 'D1').length === 2,
    )
    expect(query('select answer from access_requests order by id')).toEqual([
      { answer: 'denied' },
      { answer: null },
    ])
    host.kill()
  })

  test('the first mention while a join request waits is kept on that request and answered once allowed, and a second is not', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(botJoined('j.1', 'UOTHER'))
    await until('requested', () => requestPost() !== undefined)
    h.slack.send(mention('1.1', 'U1'))
    await until('first acked', () => acked('1.1'))
    h.slack.send(mention('1.2', 'U1'))
    await until('second acked', () => acked('1.2'))
    expect(query('select id from access_requests')).toHaveLength(1)

    pressAccess('access:user')
    await until('replied', () => repliesInChannel().length === 1)
    expect(repliesInChannel()[0]).toMatchObject({ channel: 'C1', thread_ts: '1.1', text: '返事' })
    await until('request updated', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]!.text).toContain('許しました')
    expect(h.slack.posts.filter((p) => p.channel === 'D1')).toHaveLength(1)
    host.kill()
  })

  test('a join request whose DM post failed is posted when the host starts again', async () => {
    await setupBase()
    await createHome()
    h.slack.notInChannel.add('U1')
    const first = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(botJoined('j.1', 'UOTHER'))
    await until('held', () => query('select id from access_requests').length === 1)
    first.kill(9)
    await first.exited

    h.slack.notInChannel.delete('U1')
    serveHost()
    await until('posted at startup', () => requestPost() !== undefined)
    expect(JSON.stringify(requestPost()!.blocks)).toContain('*加えた人* <@UOTHER>')
  })

  test('set --slack-user takes effect from the next message without a restart', async () => {
    await setupBase()
    await createHome()
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    expect((await h.run(['set', '--slack-user', 'U2'])).code).toBe(0)
    h.slack.send(dm('1.1', 'D1', '1.1', 'U2'))
    await until('replied to the new user', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'D1', text: '返事' })

    h.slack.send(dm('1.2', 'D1', '1.2'))
    // 受信は行を書いてから ack するので、ack の後に行が無ければ、前の利用者の DM は捨てられている
    await until('acked', () => h.slack.acks.length === 2)
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(
      db
        .query('select platform_message_id as id, from_user as fromUser from inbound_messages')
        .all(),
    ).toEqual([{ id: '1.1', fromUser: 1 }])
    db.close()
    host.kill()
  })

  test('a mention in a channel is answered in the thread under that message, the thread continues it, and the posted ts are recorded', async () => {
    await setupBase()
    await createHome()
    expect((await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])).code).toBe(
      0,
    )
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1700.1', 'U1'))
    await until('replied in the thread', () => h.slack.posts.length === 1)
    h.slack.send(mention('1700.2', 'U1', '1700.1'))
    await until('replied in the same thread', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
      ['C1', '1700.1', '返事'],
      ['C1', '1700.1', '返事'],
    ])
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(
      db
        .query('select thread_root, parent_id is null as parent from conversations order by id')
        .all(),
    ).toEqual([
      { thread_root: '', parent: 1 },
      { thread_root: '1700.1', parent: 0 },
    ])
    expect(
      db
        .query(
          'select c.thread_root, count(*) as n from sessions s join conversations c on c.id = s.conversation_id group by c.thread_root',
        )
        .all(),
    ).toEqual([{ thread_root: '1700.1', n: 1 }])
    const postedTs = () =>
      db.query('select platform_message_id from outbound_posts order by id').all()
    // Host は投稿の API が返った後で ts を書くので、偽の Slack に投稿が見えた時点ではまだ無いことがある。
    await until('posted ts recorded', () => postedTs().length === 2)
    expect(postedTs()).toEqual(h.slack.posts.map((p) => ({ platform_message_id: p.ts })))
    db.close()
    host.kill()
  })

  test('style set takes effect from the next message without a restart: a message without a mention starts a turn in a timeline channel, and a message from someone not allowed is only kept', async () => {
    await setupBase()
    await createHome()
    expect((await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])).code).toBe(
      0,
    )
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(inChannel('1.1', 'U1', '雑談'))
    await until('acked', () => h.slack.acks.length === 1)
    await Bun.sleep(100)
    expect(h.slack.posts).toEqual([])

    const set = await h.run(['style', 'set', '--conversation', 'C1', '--style', 'timeline'])
    expect(set.code).toBe(0)
    h.slack.send(inChannel('1.2', 'U1', '雑談'))
    await until('replied in the main stream', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'C1', text: '返事' })
    expect(h.slack.posts[0]?.thread_ts).toBeUndefined()

    h.slack.send(inChannel('1.3', 'UOTHER', '雑談'))
    await until('acked', () => h.slack.acks.length === 3)
    await Bun.sleep(100)
    expect(h.slack.posts).toHaveLength(1)
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(
      db
        .query(
          'select platform_message_id as id, wakes, turn_id is not null as turn from inbound_messages order by id',
        )
        .all(),
    ).toEqual([
      { id: '1.1', wakes: 0, turn: 1 },
      { id: '1.2', wakes: 1, turn: 1 },
      { id: '1.3', wakes: 0, turn: 0 },
    ])
    db.close()
    host.kill()
  })

  test('a mention inside a thread reads the earlier thread messages once, keeps them in the history, and from then on messages without a mention are answered', async () => {
    await setupBase()
    await createHome()
    expect((await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])).code).toBe(
      0,
    )
    h.slack.users.set('UOTHER', 'Alice')
    h.slack.threads.set('C1:1.0', [
      { ts: '1.0', user: 'UOTHER', text: '根の発言' },
      { ts: '1.1', user: 'U1', text: '加わる前の発言' },
      { ts: '1.2', user: 'U1', text: `<@${h.slack.identity.botUserId}> 手伝って` },
      { ts: '1.3', user: 'U1', text: '加わった後の発言' },
    ])
    const host = serveHost()
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(inChannel('1.1', 'U1', '加わる前の発言', '1.0'))
    await until('acked', () => h.slack.acks.length === 1)
    await Bun.sleep(100)
    expect(h.slack.posts).toEqual([])

    h.slack.send(mention('1.2', 'U1', '1.0'))
    await until('replied after the mention', () => h.slack.posts.length === 1)
    h.slack.send(inChannel('1.3', 'U1', '加わった後の発言', '1.0'))
    await until('replied without a mention', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => [p.channel, p.thread_ts])).toEqual([
      ['C1', '1.0'],
      ['C1', '1.0'],
    ])
    expect(h.slack.lookups.filter((l) => l.startsWith('conversations.replies'))).toEqual([
      'conversations.replies C1 1.0',
    ])
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    // 返事が届いてから、ターンを閉じて受信に結果を書くまでに間がある。
    await until(
      'turn closed',
      () =>
        db
          .query<{ n: number }, []>(
            'select count(*) as n from inbound_messages where outcome is null',
          )
          .get()?.n === 0,
    )
    expect(
      db
        .query(
          'select i.platform_message_id as id, i.sender_name as name, i.wakes, i.outcome from inbound_messages i order by i.id',
        )
        .all(),
    ).toEqual([
      { id: '1.0', name: 'Alice', wakes: 0, outcome: 'answered' },
      { id: '1.1', name: 'U1', wakes: 0, outcome: 'answered' },
      { id: '1.2', name: 'U1', wakes: 1, outcome: 'answered' },
      { id: '1.3', name: 'U1', wakes: 1, outcome: 'answered' },
    ])
    db.close()
    host.kill()
  })

  test('access lowered with the CLI while a turn runs stops that turn and tells the conversation', async () => {
    await setupBase()
    await createHome()
    const access = (level: string) =>
      h.run(['access', 'set', '--conversation', 'C1', '--access', level])
    expect((await access('everyone')).code).toBe(0)
    const host = serveHost('parked')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'UOTHER'))
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    const turnStates = () => db.query('select state from turns').all()
    await until('turn running', () => turnStates().length === 1)

    expect((await access('none')).code).toBe(0)
    await until('stopped', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'C1', text: '作業を中断しました。' })
    expect(turnStates()).toEqual([{ state: 'interrupted' }])
    expect(db.query('select status from sessions').all()).toEqual([{ status: 'active' }])
    db.close()
    host.kill()
  })
})

const stopFrom = (id: string, user: string) =>
  h.slack.sendStop({ envelopeId: id, channel: 'D1', user, threadTs: '1.1' })
const turnStates = (db: Database) => db.query('select state from turns').all()

describe.skipIf(!lockSupported)('host Working Indicator', () => {
  test('shows processing while a turn runs, clears it when the turn ends, and a stop from the user interrupts the turn', async () => {
    await setupBase()
    await createHome()
    const host = serveHost('parked')
    await until('connected', () => h.slack.openConnections() === 1)
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    expect(h.slack.statuses[0]).toEqual({
      token: tokens.bot,
      channel_id: 'D1',
      thread_ts: '1.1',
      status: 'processing',
    })

    stopFrom('s1', 'U1')
    await until('cleared', () => h.slack.statuses.length === 2)
    expect(h.slack.statuses[1]).toMatchObject({ thread_ts: '1.1', status: 'active' })
    await until('notice', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'D1', text: '作業を中断しました。' })
    expect(turnStates(db)).toEqual([{ state: 'interrupted' }])
    db.close()
    host.kill()
  })

  test('a stop from someone the conversation does not allow is dropped, and the turn keeps its indicator', async () => {
    await setupBase()
    await createHome()
    const host = serveHost('parked')
    await until('connected', () => h.slack.openConnections() === 1)
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    stopFrom('s1', 'UOTHER')
    await until('acked', () => h.slack.acks.some((a) => a.envelope_id === 's1'))
    await Bun.sleep(200)
    expect(turnStates(db)).toEqual([{ state: 'running' }])
    expect(h.slack.statuses.map((s) => s.status)).toEqual(['processing'])
    expect(h.slack.posts).toEqual([])
    db.close()
    host.kill()
  })

  test('an indicator left by a host that was killed is cleared when the next host starts', async () => {
    await setupBase()
    await createHome()
    const first = serveHost('parked')
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    first.kill(9)
    await first.exited

    serveHost('parked')
    await until('cleared by the next host', () =>
      h.slack.statuses.some((s) => s.status === 'active' && s.thread_ts === '1.1'),
    )
    expect(h.slack.statuses[0]?.status).toBe('processing')
  })
})
