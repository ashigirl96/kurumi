import { HostApi } from '@kurumi/host-api'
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

/** 同じ Kurumi Home で起こし直した Host では、Connection は残っていて、足し直しは断られるだけでよい */
export const readyClient = async (h: { readonly url: string; readonly token: string }) => {
  await callerOf(h)((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
  )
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
