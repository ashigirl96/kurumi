import { BunHttpServer } from '@effect/platform-bun'
import { HostApi } from '@kurumi/host-api'
import { Effect, Layer } from 'effect'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Kurumi } from './kurumi.ts'

const HostHandlers = HttpApiBuilder.group(
  HostApi,
  'host',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({ status: () => kurumi.status })
  }),
)

const ConnectionsHandlers = HttpApiBuilder.group(
  HostApi,
  'connections',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listConnections,
      templates: () => kurumi.listTemplates,
      add: ({ payload }) => kurumi.addConnection(payload),
      remove: ({ params }) => kurumi.removeConnection(params.name),
    })
  }),
)

const RunsHandlers = HttpApiBuilder.group(
  HostApi,
  'runs',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listRuns,
      get: ({ params }) => kurumi.getRun(params.id),
      start: ({ payload }) => kurumi.startRun(payload),
    })
  }),
)

export type ServerOptions = {
  readonly home: string
  readonly port: number
  /** ブラウザからの要求を受けてよい Web の出自 */
  readonly webOrigins: readonly string[]
}

/**
 * 自分の番地でない Host ヘッダー（DNS rebinding）と、許していない Origin（ほかのサイトのページ）の要求を断る。
 * Host API は 127.0.0.1 の上で、Connection を足し Run を始められるため。
 */
const guard =
  (o: ServerOptions) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const { headers } = yield* HttpServerRequest.HttpServerRequest
      const host = headers['host']
      const origin = headers['origin']
      const hostAllowed = host === `127.0.0.1:${o.port}` || host === `localhost:${o.port}`
      if (!hostAllowed || (origin !== undefined && !o.webOrigins.includes(origin)))
        return HttpServerResponse.empty({ status: 403 })
      return yield* app
    })

export const serverLayer = (o: ServerOptions) =>
  HttpRouter.serve(
    HttpApiBuilder.layer(HostApi).pipe(
      Layer.provide([HostHandlers, ConnectionsHandlers, RunsHandlers]),
    ),
    { middleware: guard(o), disableLogger: true },
  ).pipe(
    Layer.provide(Kurumi.layer(o.home)),
    Layer.provide(BunHttpServer.layer({ port: o.port, hostname: '127.0.0.1' })),
  )
