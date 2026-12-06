import { HostApi } from '@kurumi/host-api'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

type Client = HttpApiClient.ForApi<typeof HostApi>

const client = HttpApiClient.make(HostApi, { baseUrl: window.location.origin }).pipe(
  Effect.provide(FetchHttpClient.layer),
)

const messageOf = (e: unknown) => {
  if (typeof e !== 'object' || e === null || !('_tag' in e)) return String(e)
  if (e._tag === 'ConnectionNotFound' && 'name' in e) return `no connection named ${String(e.name)}`
  if (e._tag === 'RunNotFound' && 'id' in e) return `no run ${String(e.id)}`
  if (e._tag === 'HttpClientError')
    return 'message' in e && /\(401 /.test(String(e.message))
      ? 'open the sign-in URL that `bun run web` printed'
      : 'cannot reach the Host'
  return 'message' in e ? String(e.message) : String(e._tag)
}

export const host = <A, E>(call: (c: Client) => Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(
    client.pipe(
      Effect.flatMap(call),
      Effect.mapError((e) => new Error(messageOf(e))),
    ),
  )
