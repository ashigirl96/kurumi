import {
  decodeShellServerFrame,
  encodeShellClientFrame,
  HostApi,
  shellUrl,
  type ShellServerFrame,
} from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

export type HostClient = HttpApiClient.ForApi<typeof HostApi>

const callerOf =
  (h: { readonly url: string; readonly token: string }) =>
  <A, E>(f: (c: HostClient) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      HttpApiClient.make(HostApi, {
        baseUrl: h.url,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(h.token))),
      }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
    )

export const hostClient = (h: { readonly url: string; readonly token: string }) => {
  const call = callerOf(h)
  return {
    ok: async <A, E>(f: (c: HostClient) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
      return r.success
    },
    failure: async <A, E>(f: (c: HostClient) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Success') throw new Error('expected a failure')
      return r.failure
    },
  }
}

/** 同じ Kurumi Home で起こし直した Host では、Connection と Grant は残っているので、足すのは最初の 1 度だけにする */
export const readyClient = async (h: { readonly url: string; readonly token: string }) => {
  const call = callerOf(h)
  const added = await call((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
  )
  if (added._tag === 'Success')
    await call((c) => c.grants.add({ payload: { connection: 'anthropic' } }))
  return hostClient(h)
}

export const until = async <A>(read: () => Promise<A> | A, done: (a: A) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const a = await read()
    if (done(a)) return a
    await Bun.sleep(100)
  }
  throw new Error('timed out')
}

export const openShell = async (
  h: { readonly url: string; readonly token: string },
  query: { sessionId?: string; agent?: string; columns?: number; rows?: number } = {},
) => {
  const ws = new WebSocket(shellUrl(h.url, { columns: 80, rows: 24, ...query }), {
    headers: { authorization: `Bearer ${h.token}` },
  })
  ws.binaryType = 'arraybuffer'
  const frames: ShellServerFrame[] = []
  let output = ''
  const closed = Promise.withResolvers<void>()
  ws.addEventListener('message', (e) => {
    if (typeof e.data === 'string') frames.push(decodeShellServerFrame(e.data))
    else output += new TextDecoder().decode(e.data)
  })
  ws.addEventListener('close', () => closed.resolve())
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('the shell socket could not open')))
  })
  return {
    frames: () => frames,
    output: () => output,
    send: (text: string) => ws.send(new TextEncoder().encode(text)),
    resize: (columns: number, rows: number) =>
      ws.send(encodeShellClientFrame({ _tag: 'resize', columns, rows })),
    close: () => ws.close(),
    closed: closed.promise,
  }
}
