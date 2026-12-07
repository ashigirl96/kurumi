import { HostApi, webTokenHeader, WorkspaceBusy, workspaceBusyMessage } from '@kurumi/host-api'
import { Effect } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

type Client = HttpApiClient.ForApi<typeof HostApi>

const storageKey = 'kurumi-web-token'
const fromUrl = new URLSearchParams(window.location.hash.slice(1)).get('token')
if (fromUrl) {
  localStorage.setItem(storageKey, fromUrl)
  history.replaceState(null, '', window.location.pathname)
}

const client = HttpApiClient.make(HostApi, {
  baseUrl: window.location.origin,
  transformClient: HttpClient.mapRequest((request) =>
    HttpClientRequest.setHeader(request, webTokenHeader, localStorage.getItem(storageKey) ?? ''),
  ),
}).pipe(Effect.provide(FetchHttpClient.layer))

const messageOf = (e: unknown) => {
  if (typeof e !== 'object' || e === null || !('_tag' in e)) return String(e)
  if (e._tag === 'ConnectionNotFound' && 'name' in e) return `no connection named ${String(e.name)}`
  if (e._tag === 'RunNotFound' && 'id' in e) return `no run ${String(e.id)}`
  if (e._tag === 'WorkspaceNotFound' && 'id' in e) return `no workspace ${String(e.id)}`
  if (e._tag === 'UserInstructionNotFound' && 'path' in e) return `no file ${String(e.path)}`
  if (e._tag === 'UserInstructionsConflict' && 'path' in e)
    return `${String(e.path)} changed since you opened it, or already exists. Nothing was written.`
  if (e instanceof WorkspaceBusy) return workspaceBusyMessage(e)
  if (e._tag === 'HttpClientError')
    return 'message' in e && /\(401 /.test(String(e.message))
      ? 'open web.webloc in the Kurumi Home to sign in'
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
