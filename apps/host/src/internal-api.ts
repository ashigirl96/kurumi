import { randomBytes } from 'node:crypto'

import { BunHttpServer } from '@effect/platform-bun'
import {
  type Schedule,
  type ScheduleDetail,
  ScheduleNotFound,
  ScheduleRejected,
  type ScheduleRuleInput,
  SchedulesGroup,
} from '@kurumi/host-api'
import { Context, Effect, Layer } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApi, HttpApiBuilder } from 'effect/http-api'

/** Agent が `curl` で呼ぶ予約の宛先。Connection の宛先は Template が決めるので、Connection とぶつからない */
export const internalHost = 'kurumi.internal:443'

/** Credential Gateway が Run ごとの名札を付けるヘッダー。Agent が付けても上書きされる */
export const runTagHeader = 'x-kurumi-run'

/** Run の events に出る名前。Connection の名前に `.` は使えないので、Connection の名前とぶつからない */
export const internalConnection = 'kurumi.internal'

/** `read` は GET だけ。内部 API の GET は一覧と詳細だけである */
export type Access = 'all' | 'read'

/** 名札は Host のメモリだけが持ち、Run の Agent Sandbox が消えると外れる */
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

export type ScheduleOperations = {
  readonly listSchedules: Effect.Effect<readonly Schedule[]>
  readonly addSchedule: (input: {
    readonly name: string
    readonly prompt: string
    readonly rule: ScheduleRuleInput
    readonly maxLatenessMs?: number | undefined
  }) => Effect.Effect<Schedule, ScheduleRejected>
  readonly getSchedule: (id: string) => Effect.Effect<ScheduleDetail, ScheduleNotFound>
  readonly setSchedule: (
    id: string,
    patch: {
      readonly name?: string | undefined
      readonly prompt?: string | undefined
      readonly rule?: ScheduleRuleInput | undefined
      readonly maxLatenessMs?: number | undefined
    },
  ) => Effect.Effect<Schedule, ScheduleRejected | ScheduleNotFound>
  readonly pauseSchedule: (id: string) => Effect.Effect<Schedule, ScheduleNotFound>
  readonly resumeSchedule: (id: string) => Effect.Effect<Schedule, ScheduleNotFound>
  readonly removeSchedule: (id: string) => Effect.Effect<void, ScheduleNotFound>
}

/** Schedule の操作だけを持つ。Connection・Session・Run・Message の操作は、この API に無いので、名札があっても届かない */
class InternalApi extends HttpApi.make('kurumi-internal').add(SchedulesGroup).prefix('/api') {}

/** Host API の Schedule の操作と、内部 API の Schedule の操作は、同じ Host の処理を呼ぶ */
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
      if (access === undefined || (access === 'read' && request.method !== 'GET'))
        return HttpServerResponse.empty({ status: 403 })
      return yield* app
    })

/** Host API とは別の口。Scope が閉じると止まり、Agent が届く URL を返す */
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
