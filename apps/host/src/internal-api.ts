import { randomBytes } from 'node:crypto'

import { BunHttpServer } from '@effect/platform-bun'
import { SchedulesGroup } from '@kurumi/host-api'
import { Context, Effect, Layer } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApi, HttpApiBuilder, OpenApi } from 'effect/http-api'

import type { ScheduleOperations } from './schedules/schedules.ts'

export const internalHost = 'kurumi.internal:443'

export const runTagHeader = 'x-kurumi-run'

export const internalConnection = 'kurumi.internal'

export type RequestOrigin = 'user' | 'schedule'

const runOperations: Record<RequestOrigin, readonly string[]> = {
  user: [
    'schedules.list',
    'schedules.add',
    'schedules.get',
    'schedules.set',
    'schedules.pause',
    'schedules.resume',
    'schedules.remove',
  ],
  schedule: ['schedules.list', 'schedules.get'],
}

export type RunBadge = {
  readonly runId: string
  readonly sessionId: string
  readonly operations: readonly string[]
}

export const makeRunTags = () => {
  const badges = new Map<string, RunBadge>()
  return {
    issue: (run: { runId: string; sessionId: string; origin: RequestOrigin }) => {
      const tag = randomBytes(32).toString('hex')
      badges.set(tag, {
        runId: run.runId,
        sessionId: run.sessionId,
        operations: runOperations[run.origin],
      })
      return tag
    },
    revoke: (tag: string) => void badges.delete(tag),
    badgeOf: (tag: string | undefined) => (tag === undefined ? undefined : badges.get(tag)),
  }
}
export type RunTags = ReturnType<typeof makeRunTags>

export class InternalApi extends HttpApi.make('kurumi-internal')
  .add(SchedulesGroup)
  .prefix('/api') {}

export const scheduleHandlers =
  (kurumi: ScheduleOperations) =>
  (handlers: HttpApiBuilder.Handlers.FromGroup<(typeof InternalApi)['groups']['schedules']>) =>
    handlers.handleAll({
      list: () => kurumi.listSchedules,
      add: ({ payload }) => kurumi.addSchedule(payload),
      get: ({ params }) => kurumi.getSchedule(params.id),
      set: ({ params, payload }) => kurumi.setSchedule(params.id, payload),
      pause: ({ params }) => kurumi.pauseSchedule(params.id),
      resume: ({ params }) => kurumi.resumeSchedule(params.id),
      remove: ({ params }) => kurumi.removeSchedule(params.id),
    })

// ほかの method の操作は一覧から引けないので、通さずに断る
const operations = Object.entries(OpenApi.fromApi(InternalApi).paths).flatMap(([path, item]) =>
  (['get', 'post', 'patch', 'delete'] as const).flatMap((method) => {
    const op = item[method]
    return op === undefined
      ? []
      : [
          {
            method: method.toUpperCase(),
            path: new RegExp(`^${path.replace(/\{[^}]+\}/g, '[^/]+')}$`),
            name: op.operationId,
          },
        ]
  }),
)

const operationOf = (method: string, path: string) =>
  operations.find((o) => o.method === method && o.path.test(path))?.name

const guard =
  (tags: RunTags) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const badge = tags.badgeOf(request.headers[runTagHeader])
      if (badge === undefined)
        return HttpServerResponse.text('The request carries no Run tag.', { status: 403 })
      const path = new URL(request.url, 'http://kurumi.internal').pathname
      const operation = operationOf(request.method, path)
      if (operation === undefined)
        return HttpServerResponse.text(
          `${request.method} ${path} is not an operation of the Internal API.`,
          { status: 403 },
        )
      if (!badge.operations.includes(operation))
        return HttpServerResponse.text(
          `This Run may not call ${operation}. It may call ${badge.operations.join(', ')}.`,
          { status: 403 },
        )
      return yield* app
    })

export const serveInternalApi = (kurumi: ScheduleOperations, tags: RunTags) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      HttpRouter.serve(
        HttpApiBuilder.layer(InternalApi).pipe(
          Layer.provide(HttpApiBuilder.group(InternalApi, 'schedules', scheduleHandlers(kurumi))),
        ),
        { middleware: guard(tags), disableLogger: true, disableListenLog: true },
      ).pipe(Layer.provideMerge(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1' }))),
    )
    return HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address)
  })
