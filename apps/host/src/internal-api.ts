import { randomBytes } from 'node:crypto'

import { BunHttpServer } from '@effect/platform-bun'
import { Remark, type Request, SchedulesGroup } from '@kurumi/host-api'
import { Context, Effect, Layer, Schema } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from 'effect/http-api'

import type { ScheduleOperations } from './schedules/schedules.ts'

export const internalHostName = 'kurumi.internal'

export const internalHost = `${internalHostName}:443`

export const runTagHeader = 'x-kurumi-run'

export const internalConnection = 'kurumi.internal'

export type RequestOrigin = Request['origin']['_tag']

const runOperations: Record<RequestOrigin, readonly string[]> = {
  user: [
    'schedules.list',
    'schedules.add',
    'schedules.get',
    'schedules.set',
    'schedules.pause',
    'schedules.resume',
    'schedules.remove',
    'messages.send',
  ],
  occurrence: ['schedules.list', 'schedules.get', 'messages.send'],
}

export type RunAccess = {
  readonly runId: string
  readonly sessionId: string
  /** Run が属する Agent の id。Schedule の操作はこの Agent の Schedule だけに効く */
  readonly agentId: string
  readonly operations: readonly string[]
}

export const makeRunTags = () => {
  const tags = new Map<string, RunAccess>()
  return {
    issue: (run: { runId: string; sessionId: string; agentId: string; origin: RequestOrigin }) => {
      const tag = randomBytes(32).toString('hex')
      tags.set(tag, {
        runId: run.runId,
        sessionId: run.sessionId,
        agentId: run.agentId,
        operations: runOperations[run.origin],
      })
      return tag
    },
    revoke: (tag: string) => void tags.delete(tag),
    accessOf: (tag: string | undefined) => (tag === undefined ? undefined : tags.get(tag)),
  }
}
export type RunTags = ReturnType<typeof makeRunTags>

export class RemarkNotRecorded extends Schema.TaggedError<RemarkNotRecorded>()(
  'RemarkNotRecorded',
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}

export type RemarkOperations = {
  readonly sendRemark: (
    access: Pick<RunAccess, 'runId' | 'sessionId'>,
    text: string,
  ) => Effect.Effect<Remark, RemarkNotRecorded>
}

// 宛先は名札の Session だけなので、宛先らしい欄は黙って捨てずに断る
class RemarksGroup extends HttpApiGroup.make('messages').add(
  HttpApiEndpoint.post('send', '/messages', {
    payload: Schema.Struct({ text: Schema.NonEmptyString }),
    success: Remark.pipe(HttpApiSchema.status(201)),
    error: RemarkNotRecorded,
  })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
    .annotate(
      OpenApi.Description,
      'Send a Remark: a message the user reads in this Session while you keep working, such as progress on a long task or something you found that they should know before you finish. It answers no request; your final answer still does, so do not repeat in it what you already said in a Remark. Returns the recorded Remark, or fails with the reason if it was not recorded; then decide whether to go on without it.',
    ),
) {}

export class InternalApi extends HttpApi.make('kurumi-internal')
  .add(SchedulesGroup)
  .add(RemarksGroup)
  .prefix('/api') {}

/** 要求から、Schedule の操作の `agentId` を決める。Host API は絞らず、Internal API は名札の Agent に絞る */
export type ScheduleScope = (
  request: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<string | undefined>

export const scheduleHandlers =
  (kurumi: ScheduleOperations, scope: ScheduleScope) =>
  (handlers: HttpApiBuilder.Handlers.FromGroup<(typeof InternalApi)['groups']['schedules']>) =>
    handlers.handleAll({
      list: ({ request }) => Effect.flatMap(scope(request), kurumi.listSchedules),
      add: ({ payload, request }) =>
        Effect.flatMap(scope(request), (agentId) => kurumi.addSchedule(payload, agentId)),
      get: ({ params, request }) =>
        Effect.flatMap(scope(request), (agentId) => kurumi.getSchedule(params.id, agentId)),
      set: ({ params, payload, request }) =>
        Effect.flatMap(scope(request), (agentId) =>
          kurumi.setSchedule(params.id, payload, agentId),
        ),
      pause: ({ params, request }) =>
        Effect.flatMap(scope(request), (agentId) => kurumi.pauseSchedule(params.id, agentId)),
      resume: ({ params, request }) =>
        Effect.flatMap(scope(request), (agentId) => kurumi.resumeSchedule(params.id, agentId)),
      remove: ({ params, request }) =>
        Effect.flatMap(scope(request), (agentId) => kurumi.removeSchedule(params.id, agentId)),
    })

/** 守りを通った後に Run が終わって名札が外れたら、絞らずに通さず、要求を落とす */
const tagScope =
  (tags: RunTags): ScheduleScope =>
  (request) => {
    const access = tags.accessOf(request.headers[runTagHeader])
    return access === undefined
      ? Effect.die(new Error('The Run tag was revoked.'))
      : Effect.succeed(access.agentId)
  }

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
      const access = tags.accessOf(request.headers[runTagHeader])
      if (access === undefined)
        return HttpServerResponse.text('The request carries no Run tag.', { status: 403 })
      const path = new URL(request.url, 'http://kurumi.internal').pathname
      const operation = operationOf(request.method, path)
      if (operation === undefined)
        return HttpServerResponse.text(
          `${request.method} ${path} is not an operation of the Internal API.`,
          { status: 403 },
        )
      if (!access.operations.includes(operation))
        return HttpServerResponse.text(
          `This Run may not call ${operation}. It may call ${access.operations.join(', ')}.`,
          { status: 403 },
        )
      return yield* app
    })

export const serveInternalApi = (kurumi: ScheduleOperations & RemarkOperations, tags: RunTags) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      HttpRouter.serve(
        HttpApiBuilder.layer(InternalApi).pipe(
          Layer.provide(
            HttpApiBuilder.group(
              InternalApi,
              'schedules',
              scheduleHandlers(kurumi, tagScope(tags)),
            ),
          ),
          Layer.provide(
            HttpApiBuilder.group(InternalApi, 'messages', (handlers) =>
              handlers.handle('send', ({ payload, request }) => {
                // 守りを通った後に Run が終わって名札が外れることがある
                const access = tags.accessOf(request.headers[runTagHeader])
                return access === undefined
                  ? Effect.fail(new RemarkNotRecorded({ message: 'The Run tag was revoked.' }))
                  : kurumi.sendRemark(access, payload.text)
              }),
            ),
          ),
        ),
        { middleware: guard(tags), disableLogger: true, disableListenLog: true },
      ).pipe(Layer.provideMerge(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1' }))),
    )
    return HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address)
  })
