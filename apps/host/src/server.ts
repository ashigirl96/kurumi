import { timingSafeEqual } from 'node:crypto'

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

const DeniedHostsHandlers = HttpApiBuilder.group(
  HostApi,
  'deniedHosts',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listDeniedHosts,
      add: ({ payload }) => kurumi.addDeniedHost(payload.host),
      replace: ({ params, payload }) => kurumi.replaceDeniedHost(params.host, payload.host),
      remove: ({ params }) => kurumi.removeDeniedHost(params.host),
    })
  }),
)

const ActionsHandlers = HttpApiBuilder.group(
  HostApi,
  'actions',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({ list: () => kurumi.listActions })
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
      cancel: ({ params }) => kurumi.cancelRun(params.id),
    })
  }),
)

const WorkspacesHandlers = HttpApiBuilder.group(
  HostApi,
  'workspaces',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listWorkspaces,
      get: ({ params }) => kurumi.getWorkspace(params.id),
      reset: ({ params }) => kurumi.resetWorkspace(params.id),
      remove: ({ params }) => kurumi.removeWorkspace(params.id),
    })
  }),
)

const InstructionsHandlers = HttpApiBuilder.group(
  HostApi,
  'instructions',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      kurumi: () => kurumi.kurumiInstructions,
      list: () => kurumi.listUserInstructions,
      read: ({ query }) => kurumi.readUserInstruction(query.path),
      write: ({ payload }) => kurumi.writeUserInstruction(payload),
      remove: ({ query }) => kurumi.removeUserInstruction(query.path, query.hash),
    })
  }),
)

export type ServerOptions = {
  readonly home: string
  readonly port: number
  /** ブラウザからの要求を受けてよい Web の出自 */
  readonly webOrigins: readonly string[]
  readonly token: string
}

const sameSecret = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/**
 * Host API は Connection を足し Run を始められる。Docker Desktop ではどのコンテナからも 127.0.0.1 に届き Host ヘッダーも偽れるので、
 * Kurumi Home のトークンを求める。Web の中継はトークンを付けて流すので、ほかのサイトのページの Origin と、自分の番地でない Host ヘッダーも断る。
 */
const guard =
  (o: ServerOptions) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const { headers } = yield* HttpServerRequest.HttpServerRequest
      const host = headers['host']
      const origin = headers['origin']
      const authorized = sameSecret(headers['authorization'] ?? '', `Bearer ${o.token}`)
      const hostAllowed = host === `127.0.0.1:${o.port}` || host === `localhost:${o.port}`
      if (!authorized || !hostAllowed || (origin !== undefined && !o.webOrigins.includes(origin)))
        return HttpServerResponse.empty({ status: 403 })
      return yield* app
    })

export const serverLayer = (o: ServerOptions) =>
  HttpRouter.serve(
    HttpApiBuilder.layer(HostApi).pipe(
      Layer.provide([
        HostHandlers,
        ConnectionsHandlers,
        DeniedHostsHandlers,
        ActionsHandlers,
        RunsHandlers,
        WorkspacesHandlers,
        InstructionsHandlers,
      ]),
    ),
    { middleware: guard(o), disableLogger: true },
  ).pipe(
    Layer.provide(Kurumi.layer(o.home)),
    Layer.provide(BunHttpServer.layer({ port: o.port, hostname: '127.0.0.1' })),
  )
