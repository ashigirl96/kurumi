import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  compareDestinations,
  missingScopes,
  oauthMismatch,
  removeConnectorRoute,
  setConnectorRoute,
} from '@kurumi/connections/connector-route'
import { toRoute } from '@kurumi/connections/declaration'
import type { ConnectorRef } from '@kurumi/connections/model'
import {
  ConnectionStore,
  exclusive,
  findConnection,
  listConnections,
} from '@kurumi/connections/store'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { withStore } from './connection-store.ts'
import {
  fetchTree,
  pinnedTree,
  readPin,
  type Source,
  removeConnectorFiles,
  writePin,
} from './connector-store.ts'
import { connectorHostImage } from './image.ts'
import { addMcpRoute } from './mcp-commands.ts'
import { UserError } from './user-error.ts'

export const connectorCommands = {
  'connection route add': {
    words: ['connection', 'route', 'add'],
    args: [{ name: 'connection', value: { kind: 'connection' } }],
    options: [
      { name: 'connector', value: { kind: 'text' } },
      // リモートの MCP サーバー。--connector の代わりに使う
      { name: 'mcp', value: { kind: 'text' } },
      { name: 'yes', value: 'flag' },
    ],
    access: 'write',
  },
  'connector add': {
    words: ['connector', 'add'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [{ name: 'from', value: { kind: 'text' }, required: true }],
    access: 'write',
  },
  'connector update': {
    words: ['connector', 'update'],
    args: [{ name: 'name', value: { kind: 'text' } }],
    options: [],
    access: 'write',
  },
  'connector remove': {
    words: ['connector', 'remove'],
    args: [{ name: 'name', value: { kind: 'text' } }],
    options: [{ name: 'yes', value: 'flag' }],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

// Codemode の plugin の名前は JS の識別子で、ハイフンを含められない
const addedName = /^[a-z][a-z0-9]*$/
const connectorName = /^[a-z0-9]+(-[a-z0-9]+)*$/

export const connectorHandlers = {
  'connection route add': async ({ args: [name = ''], options, ctx }) => {
    const { deps, home } = ctx
    if ((options.connector === undefined) === (options.mcp === undefined))
      throw new UserError('give --connector or --mcp, not both')
    if (options.mcp !== undefined)
      return addMcpRoute(name, options.mcp, options.yes === 'true', ctx)
    const connectorId = options.connector ?? ''
    if (!connectorName.test(connectorId))
      throw new UserError(`invalid connector name ${connectorId}`)
    const pin = readPin(home.path, connectorId)
    const ref: ConnectorRef = pin
      ? { name: connectorId, origin: 'added', digest: pin.digest }
      : { name: connectorId, origin: 'shipped' }
    const connection = await withStore(home, deps.places, 'create', findConnection({ name }))
    if (!connection) throw new UserError(`no connection named ${name}`)

    // 宣言は信頼しない入力として取り出し、検査を通ったものだけを候補として見せる
    const declared = await deps.declareConnector(
      ref,
      connectorHostImage(deps.origin, home.path),
      pin && pinnedTree(home.path, ref),
    )
    const candidate = toRoute(ref, declared)
    if (!candidate.ok)
      throw new UserError(`connector ${connectorId} cannot be used: ${candidate.reason}`)

    const compared = compareDestinations(connection, candidate)
    for (const [alias, t] of Object.entries(candidate.route.targets))
      deps.out(
        `target ${alias}\thttps://${t.host}:${t.port}${t.basePath}\t${t.methods.join(',')}\t${t.headers.join(',') || '-'}`,
      )
    for (const { destination: d, status } of compared) {
      const attach = d.attach
        ? d.attach.kind === 'header'
          ? `${d.attach.header}: ${d.attach.format}`
          : d.attach.kind
        : 'no credential'
      deps.out(`destination ${d.host}:${d.port}\t${status}\t${attach}`)
    }
    if (candidate.oauthScopes) deps.out(`scope ${candidate.oauthScopes.join(' ')}`)
    const mismatch = oauthMismatch(connection, candidate)
    if (mismatch) throw new UserError(mismatch)
    const missing = missingScopes(connection, candidate)
    if (missing.length > 0)
      deps.out(
        `missing scope ${missing.join(' ')}\tan action that needs it may be refused by the provider; add it with: kurumi connection reconnect ${name} --scope <scope>`,
      )
    if (compared.some((c) => c.status === 'conflict'))
      throw new UserError(
        `connection ${name} already uses a destination of ${connectorId} with a different way of attaching its credential; use a new connection`,
      )

    if (options.yes !== 'true') {
      if (!process.stdin.isTTY)
        throw new UserError('pass --yes to add this route without a terminal')
      const [answer = ''] = await deps.readValues(['Add this route? [y/N]'])
      if (!/^y(es)?$/i.test(answer.trim())) throw new UserError('nothing was added')
    }

    await withStore(
      home,
      deps.places,
      'create',
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        // 見せた後に宛先が変わっていれば、書く前に読み直して断る
        yield* exclusive(() =>
          Effect.runPromise(
            setConnectorRoute(name, candidate).pipe(
              Effect.provideService(ConnectionStore, store),
              Effect.catchTag('NoSuchConnection', () =>
                Effect.fail(new UserError(`no connection named ${name}`)),
              ),
              Effect.catchTag('AttachConflict', () =>
                Effect.fail(
                  new UserError(
                    `connection ${name} changed while the route was shown; run the command again`,
                  ),
                ),
              ),
            ),
          ),
        )
      }),
    )
    deps.out(`added the ${connectorId} route to ${name}`)
  },
  'connector add': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    const from = options.from ?? ''
    const source: Source = existsSync(from)
      ? { kind: 'path', source: resolve(from) }
      : { kind: 'registry', source: from }
    if (!addedName.test(name))
      throw new UserError(`invalid connector name ${name}: lower case letters and digits only`)
    if (readPin(home.path, name)) throw new UserError(`connector ${name} is already added`)
    const image = connectorHostImage(deps.origin, home.path)
    const { digest, dir } = await fetchTree(home.path, name, source, (o) =>
      deps.fetchConnector({ ...o, image }),
    )
    const ref: ConnectorRef = { name, origin: 'added', digest }
    // 宣言が読めて検査を通るものだけを固定する
    const candidate = toRoute(ref, await deps.declareConnector(ref, image, dir))
    if (!candidate.ok) {
      removeConnectorFiles(home.path, name)
      throw new UserError(`connector ${name} cannot be used: ${candidate.reason}`)
    }
    writePin(home.path, name, { ...source, digest })
    deps.out(`pinned ${name}\t${digest}`)
    deps.out(`route it with: kurumi connection route add <connection> --connector ${name}`)
  },
  'connector update': async ({ args: [name = ''], ctx: { deps, home } }) => {
    const pin = readPin(home.path, name)
    if (!pin) throw new UserError(`no connector named ${name} was added`)
    if (pin.kind === 'path' && !existsSync(pin.source))
      throw new UserError(`${pin.source} no longer exists, so the pin stays`)
    const image = connectorHostImage(deps.origin, home.path)
    const { digest, dir } = await fetchTree(home.path, name, pin, (o) =>
      deps.fetchConnector({ ...o, image }),
    )
    if (digest === pin.digest) {
      deps.out(`${name} is up to date\t${digest}`)
      return
    }
    const ref: ConnectorRef = { name, origin: 'added', digest }
    const candidate = toRoute(ref, await deps.declareConnector(ref, image, dir))
    if (!candidate.ok) {
      rmSync(dir, { recursive: true, force: true })
      throw new UserError(`the new ${name} cannot be used, so the pin stays: ${candidate.reason}`)
    }
    const using = await withStore(
      home,
      deps.places,
      'create',
      listConnections.pipe(
        Effect.map((all) => all.filter((c) => c.routes.connector?.connector.name === name)),
      ),
    )
    let changed = false
    for (const c of using) {
      const verified = c.routes.connector!
      const aliases = new Set([
        ...Object.keys(verified.targets),
        ...Object.keys(candidate.route.targets),
      ])
      for (const alias of [...aliases].toSorted()) {
        const before = JSON.stringify(verified.targets[alias])
        const after = JSON.stringify(candidate.route.targets[alias])
        if (before === after) continue
        changed = true
        if (before) deps.out(`${c.name}\t- ${alias} ${before}`)
        if (after) deps.out(`${c.name}\t+ ${alias} ${after}`)
      }
      for (const { destination: d, status } of compareDestinations(c, candidate))
        if (status !== 'known') {
          changed = true
          deps.out(`${c.name}\tdestination ${d.host}:${d.port} ${status}`)
        }
    }
    writePin(home.path, name, { ...pin, digest })
    deps.out(`pinned ${name}\t${pin.digest.slice(0, 12)} -> ${digest.slice(0, 12)}`)
    deps.out(
      changed
        ? `the declaration changed; connections keep their verified copy until you run kurumi connection route add <connection> --connector ${name}`
        : 'the declaration did not change',
    )
  },
  'connector remove': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    if (!readPin(home.path, name)) throw new UserError(`no connector named ${name} was added`)
    if (options.yes !== 'true') {
      if (!process.stdin.isTTY) throw new UserError('pass --yes to remove it without a terminal')
      const [answer = ''] = await deps.readValues([`Remove ${name} and its routes? [y/N]`])
      if (!/^y(es)?$/i.test(answer.trim())) throw new UserError('nothing was removed')
    }
    const removed = await withStore(
      home,
      deps.places,
      'create',
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        return yield* exclusive(() =>
          Effect.runPromise(
            removeConnectorRoute(name).pipe(Effect.provideService(ConnectionStore, store)),
          ),
        )
      }),
    )
    removeConnectorFiles(home.path, name)
    deps.out(
      `removed ${name} and ${removed} route(s); connections, credentials and assignments stay`,
    )
  },
} satisfies Record<string, Handler>
