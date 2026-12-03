import { TurnId } from '@kurumi/agent-runtime/schema'
import { AgentRuntimeDb, closeRequest, markSending, openRequest } from '@kurumi/agent-runtime/store'
import type { Attachment, HostPort } from '@kurumi/connections/model'
import {
  ConnectionStore,
  ConnectionUnavailable,
  findConnection,
  readCredential,
} from '@kurumi/connections/store'
import { type GatewayPorts, PortFailure } from '@kurumi/credential-gateway/request'
import { cliRouteFor } from '@kurumi/instance/assignment'
import { egress } from '@kurumi/instance/egress'
import { judge } from '@kurumi/instance/judge'
import { InstanceDb } from '@kurumi/instance/store'
import { Effect } from 'effect'

const fieldsOf = (attach: Attachment | null | undefined): readonly string[] =>
  attach == null
    ? []
    : attach.kind === 'basic'
      ? [attach.field]
      : [...attach.format.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)

/**
 * 口の中身は、持ち主の package の関数をそのまま渡す。要求ごとに読むので、写しは持たない。
 * 記録は Instance の DB の `gateway_requests` に書く。値・Turn のトークン・クエリの値・本文は、`RequestEntry` に入らない。
 */
const port = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, PortFailure> =>
  effect.pipe(Effect.mapError((cause) => new PortFailure({ cause })))

export const gatewayPorts: Effect.Effect<
  GatewayPorts,
  never,
  ConnectionStore | InstanceDb | AgentRuntimeDb
> = Effect.gen(function* () {
  const store = yield* ConnectionStore
  const instance = yield* InstanceDb
  const runtime = yield* AgentRuntimeDb
  const withStore = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
    effect.pipe(Effect.provideService(ConnectionStore, store))
  const withInstance = <A, E>(effect: Effect.Effect<A, E, InstanceDb>) =>
    effect.pipe(Effect.provideService(InstanceDb, instance))
  const withRuntime = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
    effect.pipe(Effect.provideService(AgentRuntimeDb, runtime))
  return {
    connections: {
      get: (id) => port(withStore(findConnection({ id }))),
      credential: (id: string, to: HostPort) =>
        withStore(
          Effect.gen(function* () {
            const connection = yield* findConnection({ id })
            const attach = connection?.destinations.find(
              (d) => d.host === to.host && d.port === to.port,
            )?.attach
            const fields = fieldsOf(attach)
            if (connection?.state === 'usable' && fields.length === 0) return null
            const credential = yield* readCredential(id)
            return credential === null
              ? null
              : Object.fromEntries(
                  fields.flatMap((f) => (f in credential ? [[f, credential[f]!]] : [])),
                )
          }),
        ).pipe(
          Effect.mapError((e) =>
            e instanceof ConnectionUnavailable ? e : new PortFailure({ cause: e }),
          ),
        ),
    },
    assignments: {
      cliRoute: (agent, to) => port(withInstance(cliRouteFor(agent, to))),
      judge: (agent, connectionId, shape) => port(withInstance(judge(agent, connectionId, shape))),
      egress: (agent, to) => port(withInstance(egress(agent, to))),
    },
    records: {
      open: ({ labels, ...entry }) =>
        port(
          withRuntime(
            openRequest({
              ...entry,
              turnId: TurnId(entry.turnId),
              labelConnector: labels?.connector ?? null,
              labelAction: labels?.action ?? null,
            }),
          ),
        ),
      close: (id, result) => port(withRuntime(closeRequest(id, result))),
      sending: (id, approved) => port(withRuntime(markSending(id, approved))),
    },
  }
})
