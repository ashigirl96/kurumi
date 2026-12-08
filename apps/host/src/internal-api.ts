import { randomBytes } from 'node:crypto'

import { BunHttpServer } from '@effect/platform-bun'
import { SchedulesGroup } from '@kurumi/host-api'
import { Context, Effect, Layer } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApi, HttpApiBuilder } from 'effect/http-api'

import type { ScheduleOperations } from './schedules/schedules.ts'

export const internalHost = 'kurumi.internal:443'

export const runTagHeader = 'x-kurumi-run'

export const internalConnection = 'kurumi.internal'

export type Access = 'all' | 'read'

export const makeRunTags = () => {
  const tags = new Map<string, Access>()
  return {
    issue: (access: Access) => {
      const tag = randomBytes(32).toString('hex')
      tags.set(tag, access)
      return tag
    },
    revoke: (tag: string) => void tags.delete(tag),
    accessOf: (tag: string | undefined) => (tag === undefined ? undefined : tags.get(tag)),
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

const guard =
  (tags: RunTags) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const access = tags.accessOf(request.headers[runTagHeader])
      if (access === undefined)
        return HttpServerResponse.text('The request carries no Run tag.', { status: 403 })
      if (access === 'read' && request.method !== 'GET')
        return HttpServerResponse.text(
          'A Run started by a Schedule can only read Schedules. Tell the user to change the Schedule instead.',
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
