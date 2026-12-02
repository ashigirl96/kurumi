import {
  compareDestinations,
  missingScopes,
  oauthMismatch,
  setConnectorRoute,
} from '@kurumi/connections/connector-route'
import { toRoute } from '@kurumi/connections/declaration'
import type { ConnectorRef } from '@kurumi/connections/model'
import { ConnectionStore, exclusive, findConnection } from '@kurumi/connections/store'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { withStore } from './connection-store.ts'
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
} as const satisfies Record<string, CommandSpec>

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
    const ref: ConnectorRef = { name: connectorId, origin: 'shipped' }
    const connection = await withStore(home, deps.places, 'create', findConnection({ name }))
    if (!connection) throw new UserError(`no connection named ${name}`)

    // 宣言は信頼しない入力として取り出し、検査を通ったものだけを候補として見せる
    const declared = await deps.declareConnector(ref, connectorHostImage(deps.origin, home.path))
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
} satisfies Record<string, Handler>
