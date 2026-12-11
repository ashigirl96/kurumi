import { type Connection as StoredConnection, templates } from '@kurumi/connections/model'
import type { openConnections } from '@kurumi/connections/store'
import {
  type Connection,
  ConnectionNotFound,
  ConnectionRejected,
  type Template,
} from '@kurumi/host-api'
import { Effect } from 'effect'

export type ConnectionOperations = {
  readonly listConnections: Effect.Effect<readonly Connection[]>
  readonly listTemplates: Effect.Effect<readonly Template[]>
  readonly addConnection: (input: {
    readonly template: string
    readonly name?: string | undefined
    readonly secret: string
  }) => Effect.Effect<Connection, ConnectionRejected>
  readonly setConnectionEnabled: (
    name: string,
    enabled: boolean,
  ) => Effect.Effect<Connection, ConnectionNotFound>
  readonly setPluginEnabled: (
    name: string,
    enabled: boolean,
  ) => Effect.Effect<Connection, ConnectionNotFound | ConnectionRejected>
  readonly removeConnection: (name: string) => Effect.Effect<void, ConnectionNotFound>
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 秘密を入れる欄の名前は Host の中に留める */
const toApiConnection = ({ plugin, ...rest }: StoredConnection): Connection =>
  plugin === undefined ? rest : { ...rest, plugin: { name: plugin.name, enabled: plugin.enabled } }

export const makeConnections = (
  store: ReturnType<typeof openConnections>,
  codemodeChanged: Effect.Effect<void>,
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
    }).pipe(Effect.tap(() => codemodeChanged)),

  setConnectionEnabled: (name, enabled) =>
    Effect.try({
      try: () => {
        store.setEnabled(name, enabled)
        return toApiConnection(store.list().find((c) => c.name === name)!)
      },
      catch: () => new ConnectionNotFound({ name }),
    }).pipe(Effect.tap(() => codemodeChanged)),

  setPluginEnabled: (name, enabled) =>
    Effect.gen(function* () {
      const connection = store.list().find((c) => c.name === name)
      if (!connection) return yield* new ConnectionNotFound({ name })
      if (!connection.plugin)
        return yield* new ConnectionRejected({
          message: `connection ${name} has no Plugin`,
        })
      store.setPluginEnabled(name, enabled)
      return toApiConnection({ ...connection, plugin: { ...connection.plugin, enabled } })
    }).pipe(Effect.tap(() => codemodeChanged)),

  removeConnection: (name) =>
    Effect.try({
      try: () => store.remove(name),
      catch: () => new ConnectionNotFound({ name }),
    }).pipe(Effect.andThen(codemodeChanged)),
})
