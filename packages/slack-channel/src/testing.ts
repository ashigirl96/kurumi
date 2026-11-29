import type { ServerWebSocket } from 'bun'
import { z } from 'zod'

const Post = z.object({
  channel: z.string(),
  text: z.string(),
  blocks: z.array(z.object({ type: z.string() })).optional(),
  unfurl_links: z.boolean(),
  unfurl_media: z.boolean(),
})
const Ack = z.object({
  envelope_id: z.string(),
  payload: z.object({ response_type: z.string(), text: z.string() }).optional(),
})

export type FakeSlack = {
  readonly apiBase: string
  readonly posts: z.infer<typeof Post>[]
  readonly acks: z.infer<typeof Ack>[]
  readonly connections: () => number
  readonly send: (message: Record<string, unknown>) => void
  readonly sendRaw: (frame: string) => void
  readonly stop: () => void
}

/** apps.connections.open と chat.postMessage に答え、WebSocket でイベントを流す loopback の Slack。 */
export const fakeSlack = (): FakeSlack => {
  const posts: FakeSlack['posts'] = []
  const acks: FakeSlack['acks'] = []
  const sockets: ServerWebSocket[] = []
  let opened = 0
  const listener = Bun.serve({
    port: 0,
    async fetch(request, self) {
      const url = new URL(request.url)
      if (url.pathname === '/ws') return self.upgrade(request) ? undefined : new Response('no')
      if (url.pathname === '/api/apps.connections.open')
        return Response.json({ ok: true, url: `ws://127.0.0.1:${self.port}/ws` })
      if (url.pathname === '/api/chat.postMessage') {
        posts.push(Post.parse(await request.json()))
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        opened += 1
        sockets.push(ws)
        ws.send(JSON.stringify({ type: 'hello' }))
      },
      message(_ws, data) {
        acks.push(Ack.parse(JSON.parse(String(data))))
      },
    },
  })
  return {
    apiBase: `http://127.0.0.1:${listener.port}/api`,
    posts,
    acks,
    connections: () => opened,
    send: (message) => sockets.at(-1)?.send(JSON.stringify(message)),
    sendRaw: (frame) => sockets.at(-1)?.send(frame),
    stop: () => void listener.stop(true),
  }
}
