import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'

import { Message } from '@kurumi/host-api'
import { Schema } from 'effect'

import { type HostClient, readyClient, until } from './testing/client.ts'
import { fakeDocker, startHost } from './testing/harness.ts'

const send = (text: string, sessionId?: string) => (c: HostClient) =>
  c.messages.send({ payload: { text, sessionId } })

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('Message は保存してから 202 で返り、Session の ID を省くと新しい Session ができる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const response = await fetch(`${h.url}/api/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(response.status).toBe(202)
    const accepted = Schema.decodeUnknownSync(Message)(await response.json())
    expect(accepted).toMatchObject({ text: 'hello', status: { _tag: 'delivered' } })
    expect(accepted.sessionId).toMatch(uuid)
    expect(await ok((c) => c.sessions.list())).toEqual([
      expect.objectContaining({ id: accepted.sessionId, createdAt: accepted.receivedAt }),
    ])
    expect(await ok((c) => c.messages.get({ params: { id: accepted.id } }))).toEqual(accepted)

    const second = await ok(send('another one'))
    expect(second.sessionId).not.toBe(accepted.sessionId)
    expect(await ok((c) => c.sessions.list())).toHaveLength(2)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host を kill -9 で止めて起こし直しても、受け付けた Message は残る', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const a = await ok(send('A'))
    const b = await ok(send('B', a.sessionId))
    await h.kill()

    const again = await docker.start(h.home)
    try {
      const after = await readyClient(again)
      const detail = await after.ok((c) => c.sessions.get({ params: { id: a.sessionId } }))
      expect(detail.messages.map((m) => [m.id, m.text])).toEqual([
        [a.id, 'A'],
        [b.id, 'B'],
      ])
      expect(await after.ok((c) => c.messages.get({ params: { id: b.id } }))).toMatchObject({
        text: 'B',
        sessionId: a.sessionId,
      })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Host の環境に CLAUDE_CODE_RESUME_INTERRUPTED_TURN があっても、Agent Sandbox には渡さない', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await startHost('http://localhost:5173', {
    ...docker.env,
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
  })
  try {
    const { ok } = await readyClient(h)
    await ok(send('hi'))
    const [args] = await until(docker.claudeArgs, (lines) => lines.length === 1)
    expect(args).toContain('-e CLAUDE_CODE_ENTRYPOINT')
    expect(args).not.toContain('CLAUDE_CODE_RESUME_INTERRUPTED_TURN')
  } finally {
    await h.stop()
    docker.remove()
  }
})
