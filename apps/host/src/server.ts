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
      setEnabled: ({ params, payload }) =>
        kurumi.setConnectionEnabled(params.name, payload.enabled),
      remove: ({ params }) => kurumi.removeConnection(params.name),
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
      cancel: ({ params }) => kurumi.cancelRun(params.id),
    })
  }),
)

const MessagesHandlers = HttpApiBuilder.group(
  HostApi,
  'messages',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      send: ({ payload }) => kurumi.sendMessage(payload),
      get: ({ params }) => kurumi.getMessage(params.id),
    })
  }),
)

const SessionsHandlers = HttpApiBuilder.group(
  HostApi,
  'sessions',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listSessions,
      get: ({ params }) => kurumi.getSession(params.id),
      remove: ({ params }) => kurumi.removeSession(params.id),
    })
  }),
)

const SchedulesHandlers = HttpApiBuilder.group(
  HostApi,
  'schedules',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listSchedules,
      add: ({ payload }) => kurumi.addSchedule(payload),
      get: ({ params }) => kurumi.getSchedule(params.id),
      set: ({ params, payload }) => kurumi.setSchedule(params.id, payload),
      pause: ({ params }) => kurumi.pauseSchedule(params.id),
      resume: ({ params }) => kurumi.resumeSchedule(params.id),
      remove: ({ params }) => kurumi.removeSchedule(params.id),
    })
  }),
)

export type ServerOptions = {
  readonly home: string
  readonly deniedHostsFile: string
  readonly port: number
  /** ブラウザからの要求を受けてよい Web の出自 */
  readonly webOrigins: readonly string[]
  readonly token: string
}

const sameSecret = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/**
 * Host API は Connection を足し Message を送れる。Docker Desktop ではどのコンテナからも 127.0.0.1 に届き Host ヘッダーも偽れるので、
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
        ActionsHandlers,
        RunsHandlers,
        MessagesHandlers,
        SessionsHandlers,
        SchedulesHandlers,
      ]),
    ),
    { middleware: guard(o), disableLogger: true },
  ).pipe(
    Layer.provide(Kurumi.layer(o.home, o.deniedHostsFile)),
    Layer.provide(BunHttpServer.layer({ port: o.port, hostname: '127.0.0.1' })),
  )
