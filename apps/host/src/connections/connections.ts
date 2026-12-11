import {
  type Connection as StoredConnection,
  type Grant as StoredGrant,
  templates,
} from '@kurumi/connections/model'
import type { openConnections } from '@kurumi/connections/store'
import {
  type Connection,
  ConnectionNotFound,
  ConnectionRejected,
  type Grant,
  GrantRejected,
  type Template,
  AgentNotFound,
} from '@kurumi/host-api'
import { Effect } from 'effect'

import { agentIdOf } from '../agents.ts'
import type { KurumiDb } from '../db/kurumi-db.ts'
import type { Revocations } from '../execution/revocation.ts'
import { messageOf } from '../message-of.ts'

export type ConnectionOperations = {
  readonly listConnections: Effect.Effect<readonly Connection[]>
  readonly listTemplates: Effect.Effect<readonly Template[]>
  readonly addConnection: (input: {
    readonly template: string
    readonly name?: string | undefined
    readonly secret: string
  }) => Effect.Effect<Connection, ConnectionRejected>
  readonly removeConnection: (name: string) => Effect.Effect<void, ConnectionNotFound>
  /** 名前・宛先・Grant を保ち、秘密だけを替える。その Connection の Grant を持つ Agent の Run と Shell を止める */
  readonly replaceCredential: (
    name: string,
    secret: string,
  ) => Effect.Effect<Connection, ConnectionRejected | ConnectionNotFound>
}

/** `agent` は Agent の名前。省くと Default Agent */
export type GrantOperations = {
  readonly listGrants: (
    agent?: string,
  ) => Effect.Effect<readonly Grant[], GrantRejected | AgentNotFound>
  readonly addGrant: (input: {
    readonly connection: string
    readonly agent?: string | undefined
  }) => Effect.Effect<Grant, GrantRejected | AgentNotFound>
  readonly removeGrant: (
    connection: string,
    agent?: string,
  ) => Effect.Effect<void, GrantRejected | AgentNotFound>
  readonly setGrantPluginEnabled: (
    connection: string,
    enabled: boolean,
    agent?: string,
  ) => Effect.Effect<Grant, GrantRejected | AgentNotFound>
}

/** 秘密を入れる欄の名前は Host の中に留める */
const toApiConnection = ({ plugin, ...rest }: StoredConnection): Connection =>
  plugin === undefined ? rest : { ...rest, plugin: { name: plugin.name } }

const toApiGrant = ({ plugin, ...rest }: StoredGrant): Grant =>
  plugin === undefined ? rest : { ...rest, plugin: { name: plugin.name, enabled: plugin.enabled } }

export const makeConnections = (
  store: ReturnType<typeof openConnections>,
  revoking: Revocations['revoking'],
): ConnectionOperations => ({
  listConnections: Effect.sync(() => store.list().map(toApiConnection)),

  listTemplates: Effect.succeed(
    Object.entries(templates).map(([name, { plugin, ...t }]) => ({
      name,
      ...t,
      ...(plugin ? { plugin: plugin.name } : {}),
    })),
  ),

  addConnection: ({ template, name, secret }) =>
    Effect.try({
      try: () => toApiConnection(store.add(template, name, secret)),
      catch: (e) => new ConnectionRejected({ message: messageOf(e) }),
    }),

  removeConnection: (name) =>
    Effect.try({
      try: () =>
        revoking(
          () => store.agentsOf(name),
          () => store.remove(name),
        ),
      catch: () => new ConnectionNotFound({ name }),
    }),

  replaceCredential: (name, secret) =>
    Effect.try({
      try: () =>
        toApiConnection(
          revoking(
            () => store.agentsOf(name),
            () => store.replaceCredential(name, secret),
          ),
        ),
      catch: (e) =>
        store.list().some((c) => c.name === name)
          ? new ConnectionRejected({ message: messageOf(e) })
          : new ConnectionNotFound({ name }),
    }),
})

/** Grant は Agent の id で持つ。名前から id への引きと、省いたときの Default Agent は Host が決める */
export const makeGrants = (
  store: ReturnType<typeof openConnections>,
  agents: Pick<KurumiDb, 'agentIdOf' | 'defaultAgentId'>,
  revoking: Revocations['revoking'],
): GrantOperations => {
  const guarded = <A>(name: string | undefined, f: (agentId: string) => A) =>
    agentIdOf(agents, name).pipe(
      Effect.flatMap((id) =>
        Effect.try({
          try: () => f(id),
          catch: (e) => new GrantRejected({ message: messageOf(e) }),
        }),
      ),
    )
  return {
    listGrants: (agent) => guarded(agent, (id) => store.grants(id).map(toApiGrant)),
    addGrant: ({ connection, agent }) =>
      guarded(agent, (id) => toApiGrant(store.grant(id, connection))),
    removeGrant: (connection, agent) =>
      guarded(agent, (id) =>
        revoking(
          () => [id],
          () => store.revoke(id, connection),
        ),
      ),
    setGrantPluginEnabled: (connection, enabled, agent) =>
      guarded(agent, (id) => toApiGrant(store.setPluginEnabled(id, connection, enabled))),
  }
}
