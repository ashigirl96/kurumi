import { timingSafeEqual } from 'node:crypto'

import { BunHttpServer } from '@effect/platform-bun'
import {
  decodeShellClientFrame,
  encodeShellServerFrame,
  HostApi,
  ShellQuery,
  shellPath,
} from '@kurumi/host-api'
import { Effect, Layer } from 'effect'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Socket } from 'effect/socket'

import { dockerSandboxLayer } from './agent-sandbox/docker.ts'
import { Kurumi } from './kurumi.ts'

const HostHandlers = HttpApiBuilder.group(
  HostApi,
  'host',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({ status: () => kurumi.status })
  }),
)

const AgentsHandlers = HttpApiBuilder.group(
  HostApi,
  'agents',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: () => kurumi.listAgents,
      create: ({ payload }) => kurumi.createAgent(payload.name),
      setDefault: ({ payload }) => kurumi.setDefaultAgent(payload.name),
      remove: ({ params }) => kurumi.deleteAgent(params.name),
    })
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
      replaceCredential: ({ params, payload }) =>
        kurumi.replaceCredential(params.name, payload.secret),
    })
  }),
)

const GrantsHandlers = HttpApiBuilder.group(
  HostApi,
  'grants',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: ({ query }) => kurumi.listGrants(query.agent),
      add: ({ payload }) => kurumi.addGrant(payload),
      remove: ({ params, query }) => kurumi.removeGrant(params.connection, query.agent),
      setPluginEnabled: ({ params, payload }) =>
        kurumi.setGrantPluginEnabled(params.connection, payload.enabled, payload.agent),
    })
  }),
)

const ActionsHandlers = HttpApiBuilder.group(
  HostApi,
  'actions',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({ list: ({ query }) => kurumi.listActions(query.agent) })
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
      get: ({ params }) => kurumi.getRequest(params.id),
    })
  }),
)

const SessionsHandlers = HttpApiBuilder.group(
  HostApi,
  'sessions',
  Effect.fn(function* (handlers) {
    const kurumi = yield* Kurumi
    return handlers.handleAll({
      list: ({ query }) => kurumi.listSessions(query.agent),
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
      list: ({ query }) => kurumi.listSchedulesOfAgent(query.agent),
      add: ({ payload: { agent, ...input } }) => kurumi.addScheduleToAgent(input, agent),
      get: ({ params }) => kurumi.getSchedule(params.id, undefined),
      set: ({ params, payload }) => kurumi.setSchedule(params.id, payload, undefined),
      pause: ({ params }) => kurumi.pauseSchedule(params.id, undefined),
      resume: ({ params }) => kurumi.resumeSchedule(params.id, undefined),
      remove: ({ params }) => kurumi.removeSchedule(params.id, undefined),
    })
  }),
)

const ShellRoute = HttpRouter.add(
  'GET',
  shellPath,
  Effect.gen(function* () {
    const kurumi = yield* Kurumi
    const request = yield* HttpServerRequest.HttpServerRequest
    const query = yield* HttpServerRequest.schemaSearchParams(ShellQuery).pipe(Effect.option)
    if (query._tag === 'None') return HttpServerResponse.empty({ status: 400 })
    const { sessionId, agent, columns, rows } = query.value
    const socket = yield* request.upgrade
    yield* Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* socket.writer
        const { pull } = yield* socket.reader
        const send = (data: Uint8Array | string) => Effect.runSync(writer.write(data))
        const early: Uint8Array[] = []
        let opened = false
        const opening = yield* kurumi
          .openShell({
            sessionId,
            agent,
            columns,
            rows,
            output: (bytes) => (opened ? send(bytes) : void early.push(bytes)),
          })
          .pipe(Effect.result)
        if (opening._tag === 'Failure') {
          send(encodeShellServerFrame(opening.failure))
          yield* writer.write(new Socket.CloseEvent(1000))
        } else {
          const shell = opening.success
          send(encodeShellServerFrame({ _tag: 'opened' }))
          for (const bytes of early) send(bytes)
          opened = true
          const reading = Effect.forever(
            pull.pipe(
              Effect.flatMap((batch) =>
                Effect.sync(() => {
                  for (const data of batch) {
                    if (typeof data === 'string') {
                      const frame = decodeShellClientFrame(data)
                      shell.resize(frame.columns, frame.rows)
                    } else shell.write(data)
                  }
                }),
              ),
            ),
          )
          const code = yield* Effect.raceFirst(
            reading.pipe(Effect.ignore, Effect.as(undefined)),
            shell.exited,
          ).pipe(Effect.ensuring(shell.close))
          if (code !== undefined) send(encodeShellServerFrame({ _tag: 'exited', code }))
          yield* writer.write(new Socket.CloseEvent(1000))
        }
      }).pipe(Effect.ignore),
    )
    return HttpServerResponse.empty()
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
    Layer.mergeAll(
      HttpApiBuilder.layer(HostApi).pipe(
        Layer.provide([
          HostHandlers,
          AgentsHandlers,
          ConnectionsHandlers,
          GrantsHandlers,
          ActionsHandlers,
          RunsHandlers,
          MessagesHandlers,
          SessionsHandlers,
          SchedulesHandlers,
        ]),
      ),
      ShellRoute,
    ),
    { middleware: guard(o), disableLogger: true },
  ).pipe(
    Layer.provide(
      Kurumi.layer(o.home, o.deniedHostsFile).pipe(Layer.provide(dockerSandboxLayer(o.home))),
    ),
    Layer.provide(BunHttpServer.layer({ port: o.port, hostname: '127.0.0.1' })),
  )
