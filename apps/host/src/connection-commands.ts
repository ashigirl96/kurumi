import { existsSync } from 'node:fs'

import { candidateNames, findCandidate } from '@kurumi/connections/candidates'
import type { Attachment, Connection, HostPort } from '@kurumi/connections/model'
import { listOAuthClients } from '@kurumi/connections/oauth-store'
import {
  ConnectionStore,
  addConnection,
  exclusive,
  findConnection,
  listConnections,
  removeConnection,
  replaceCredential,
  setStopped,
} from '@kurumi/connections/store'
import { usesOf } from '@kurumi/instance/assignment'
import { Effect } from 'effect'

import {
  accountTaken,
  credentialOf,
  describeCandidate,
  parseSecret,
  verifiedAccount,
} from './candidate-input.ts'
import type { CliDeps, Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { assertKeyOutsideHome, discardCredentials, withStore } from './connection-store.ts'
import type { KurumiHome } from './home.ts'
import { tryHostLock } from './host-lock.ts'
import { withInstanceDb } from './instances.ts'
import { importLegacy } from './legacy-import.ts'
import { lockSupported, release } from './lock.ts'
import { nameRule } from './names.ts'
import { instanceDbPath, instanceNames, connectionsDbPath } from './paths.ts'
import { UserError } from './user-error.ts'

export const connectionCommands = {
  'connection add': {
    words: ['connection', 'add'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      { name: 'destination', value: { kind: 'text' } },
      { name: 'header', value: { kind: 'text' } },
      { name: 'format', value: { kind: 'text' } },
      { name: 'from', value: { kind: 'choice', values: candidateNames } },
      { name: 'yes', value: 'flag' },
    ],
    access: 'write',
  },
  'connection list': {
    words: ['connection', 'list'],
    args: [],
    options: [],
    access: 'read',
  },
  'connection replace': {
    words: ['connection', 'replace'],
    args: [{ name: 'name', value: { kind: 'connection' } }],
    options: [],
    access: 'write',
  },
  'connection stop': {
    words: ['connection', 'stop'],
    args: [{ name: 'name', value: { kind: 'connection' } }],
    options: [],
    access: 'write',
  },
  'connection resume': {
    words: ['connection', 'resume'],
    args: [{ name: 'name', value: { kind: 'connection' } }],
    options: [],
    access: 'write',
  },
  'connection remove': {
    words: ['connection', 'remove'],
    args: [{ name: 'name', value: { kind: 'connection' } }],
    options: [],
    access: 'write',
  },
  'connection discard-credentials': {
    words: ['connection', 'discard-credentials'],
    args: [],
    options: [{ name: 'yes', value: 'flag', required: true }],
    access: 'write',
  },
  'connection import': {
    words: ['connection', 'import'],
    args: [],
    options: [],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

const hostRule = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
const headerRule = /^[a-z0-9]+(-[a-z0-9]+)*$/

const parseDestination = (raw: string): HostPort => {
  const [host = '', port, ...rest] = raw.trim().toLowerCase().split(':')
  const portNumber = port === undefined ? 443 : /^\d{1,5}$/.test(port) ? Number(port) : 0
  if (!hostRule.test(host) || rest.length > 0 || portNumber < 1 || portNumber > 65535)
    throw new UserError(`invalid destination ${raw}; give host or host:port (https only)`)
  return { host, port: portNumber }
}

/** 宛先は、コンマで区切って 1 つの option に並べる */
export const parseDestinations = (raw: string) => {
  const parsed = raw.split(',').map(parseDestination)
  const seen = new Set<string>()
  for (const d of parsed) {
    const key = `${d.host}:${d.port}`
    if (seen.has(key)) throw new UserError(`destination ${key} is given twice`)
    seen.add(key)
  }
  return parsed
}

const parseAttachment = (header: string | undefined, format: string | undefined) => {
  if (header === undefined) {
    if (format !== undefined) throw new UserError('--format needs --header')
    return null
  }
  const name = header.toLowerCase()
  if (!headerRule.test(name)) throw new UserError(`invalid header name ${header}`)
  const shape = format ?? 'Bearer {value}'
  if (!shape.includes('{value}') || /[\r\n]/.test(shape))
    throw new UserError('--format must be one line that contains {value}')
  return { kind: 'header', header: name, format: shape } satisfies Attachment
}

/** 付け方が名指す欄（確かめの要求の付け方を先に数える）。ここに無い欄の値は、Connection は持たない */
const fieldsOf = (connection: Connection) => {
  const fields = new Set<string>()
  for (const { attach } of [...(connection.verify ?? []), ...connection.destinations]) {
    if (attach?.kind === 'header')
      for (const m of attach.format.matchAll(/\{(\w+)\}/g)) fields.add(m[1] ?? '')
    if (attach?.kind === 'basic') fields.add(attach.field)
  }
  return [...fields]
}

const noSuchConnection = (name: string) => new UserError(`no connection named ${name}`)

const changeState =
  (stopped: boolean): Handler =>
  async ({ args: [name = ''], ctx: { deps, home } }) => {
    await withStore(
      home,
      deps.places,
      'create',
      setStopped(name, stopped).pipe(
        Effect.catchTag('NoSuchConnection', () => Effect.fail(noSuchConnection(name))),
      ),
    )
    deps.out(`${stopped ? 'stopped' : 'resumed'} ${name}`)
  }

const addFromCandidate = async (
  name: string,
  from: string,
  yes: boolean,
  { deps, home }: { deps: CliDeps; home: KurumiHome },
) => {
  const candidate = findCandidate(from)
  if (!candidate) throw new UserError(`no candidate named ${from}`)
  for (const line of describeCandidate(candidate)) deps.out(line)
  if (!yes) {
    if (!deps.confirm) throw new UserError('confirm the destinations above with --yes')
    if (!(await deps.confirm('Send the credential to these destinations?')))
      throw new UserError('not confirmed')
  }
  const credential = credentialOf(
    candidate,
    await deps.readValues(candidate.fields.map((f) => f.prompt)),
  )
  const account = await verifiedAccount(
    candidate.verify,
    candidate.destinations,
    credential,
    deps.fetch,
  )
  await withStore(
    home,
    deps.places,
    'create',
    Effect.gen(function* () {
      const store = yield* ConnectionStore
      const run = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
        Effect.runPromise(effect.pipe(Effect.provideService(ConnectionStore, store)))
      // 同じアカウントの確かめから書くまで保管の書き込みロックを持つので、同時の 2 つの登録は 1 つだけが通る。
      yield* exclusive(async () => {
        const taken = accountTaken(candidate, account, await run(listConnections))
        if (taken) throw new UserError(`that Slack app is already registered as ${taken.name}`)
        await run(
          addConnection(
            {
              name,
              service: candidate.service,
              account,
              model: candidate.model,
              destinations: candidate.destinations,
              routes: candidate.routes,
              verify: candidate.verify,
            },
            credential,
          ).pipe(
            Effect.catchTag('NameTaken', () =>
              Effect.fail(new UserError(`a connection named ${name} already exists`)),
            ),
          ),
        )
      })
    }),
  )
  deps.out(`added ${name}`)
}

export const connectionHandlers = {
  'connection add': async ({ args: [name = ''], options, ctx }) => {
    const { deps, home } = ctx
    if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
    if (options.from !== undefined) {
      if (
        options.destination !== undefined ||
        options.header !== undefined ||
        options.format !== undefined
      )
        throw new UserError('--from cannot be combined with --destination, --header or --format')
      return addFromCandidate(name, options.from, options.yes === 'true', ctx)
    }
    if (options.destination === undefined)
      throw new UserError('--destination or --from is required')
    if (options.yes === 'true') throw new UserError('--yes goes with --from')
    const hosts = parseDestinations(options.destination ?? '')
    const attach = parseAttachment(options.header, options.format)
    // 値を確かめてから保管に触れるので、断った命令は鍵も保管も作らない。
    const credential = attach
      ? { value: parseSecret(await deps.readValues(['Credential value'])) }
      : null
    await withStore(
      home,
      deps.places,
      'create',
      addConnection(
        {
          name,
          service: hosts[0]?.host ?? name,
          destinations: hosts.map((h) => ({ ...h, attach })),
          routes: { cli: { destinations: hosts } },
        },
        credential,
      ).pipe(
        Effect.catchTag('NameTaken', () =>
          Effect.fail(new UserError(`a connection named ${name} already exists`)),
        ),
      ),
    )
    deps.out(`added ${name}`)
  },
  'connection list': async ({ ctx: { deps, home } }) => {
    assertKeyOutsideHome(home, deps.places)
    if (!existsSync(connectionsDbPath(home.path))) return
    for (const c of await withStore(home, deps.places, 'open', listConnections))
      deps.out(
        [
          c.name,
          c.service,
          c.state,
          Object.keys(c.routes).join(',') || '-',
          c.destinations.map((d) => `${d.host}:${d.port}`).join(','),
        ].join('\t'),
      )
  },
  'connection replace': async ({ args: [name = ''], ctx: { deps, home } }) => {
    const connection = await withStore(home, deps.places, 'create', findConnection({ name }))
    if (!connection) throw noSuchConnection(name)
    if (connection.oauth)
      throw new UserError(`connection ${name} uses OAuth; run: kurumi connection reconnect ${name}`)
    const fields = fieldsOf(connection)
    if (fields.length === 0) throw new UserError(`connection ${name} takes no credential`)
    const lines = await deps.readValues(fields.map((f) => `Credential ${f}`))
    const credential = Object.fromEntries(
      fields.map((f, i) => [f, parseSecret(lines.slice(i, i + 1))]),
    )
    const account = await verifiedAccount(
      connection.verify,
      connection.destinations,
      credential,
      deps.fetch,
    )
    await withStore(
      home,
      deps.places,
      'create',
      replaceCredential(name, credential, account).pipe(
        Effect.catchTag('NoSuchConnection', () => Effect.fail(noSuchConnection(name))),
        Effect.catchTag('AccountChanged', () =>
          Effect.fail(
            new UserError(`the new credential belongs to a different account than ${name}`),
          ),
        ),
      ),
    )
    deps.out(`replaced ${name}`)
  },
  'connection stop': changeState(true),
  'connection resume': changeState(false),
  'connection remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    await withStore(
      home,
      deps.places,
      'create',
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        const find = () =>
          Effect.runPromise(
            findConnection({ name }).pipe(Effect.provideService(ConnectionStore, store)),
          )
        // 使われているかを見てから消すまで保管の書き込みロックを持つので、見た後に Assignment を足す命令と重ならない。
        yield* exclusive(async () => {
          const connection = await find()
          if (!connection) throw noSuchConnection(name)
          const uses: string[] = []
          for (const instance of instanceNames(home.path)) {
            if (!existsSync(instanceDbPath(home.path, instance))) continue
            const found = await withInstanceDb(home.path, instance, usesOf(connection.id)).catch(
              (e: unknown) => {
                throw new UserError(
                  `cannot read instance ${instance}, so ${name} was not removed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`,
                )
              },
            )
            uses.push(...found.map((u) => `${u} of ${instance}`))
          }
          if (uses.length > 0)
            throw new UserError(
              `connection ${name} is used by ${uses.join(', ')}; remove the assignment first`,
            )
          await Effect.runPromise(
            removeConnection(name).pipe(
              Effect.provideService(ConnectionStore, store),
              Effect.catchTag('NoSuchConnection', () => Effect.fail(noSuchConnection(name))),
            ),
          )
        })
      }),
    )
    deps.out(`removed ${name}`)
  },
  'connection import': async ({ ctx: { deps, home } }) => {
    for (const line of await importLegacy(home, deps)) deps.out(line)
  },
  'connection discard-credentials': async ({ ctx: { deps, home } }) => {
    // Host は起動時に読んだ鍵を持ち続けるので、動いている Host があるうちは鍵を替えない。確かめた後に Host が起動する隙間も、錠を持って塞ぐ。
    const held: number[] = []
    try {
      if (lockSupported) {
        const running: string[] = []
        for (const instance of instanceNames(home.path)) {
          const fd = tryHostLock(home.path, instance)
          if (fd === undefined) running.push(instance)
          else held.push(fd)
        }
        if (running.length > 0)
          throw new UserError(
            `instance ${running.join(', ')} is running and holds the current key; stop it, run this command again, then start it`,
          )
      }
      await discard(home, deps)
    } finally {
      for (const fd of held) release(fd)
    }
  },
} satisfies Record<string, Handler>

const discard = async (home: KurumiHome, deps: CliDeps) => {
  const count = discardCredentials(home, deps.places)
  deps.out(`discarded ${count} credentials under a new key`)
  if (!existsSync(connectionsDbPath(home.path))) return
  for (const c of await withStore(home, deps.places, 'open', listConnections))
    if (c.state === 'reconnect')
      deps.out(
        c.oauth
          ? `consent again: kurumi connection reconnect ${c.name}`
          : `enter the value again: kurumi connection replace ${c.name}`,
      )
  for (const c of await withStore(home, deps.places, 'open', listOAuthClients))
    if (!c.isPublic)
      deps.out(`enter the client secret again: kurumi oauth-client replace ${c.name}`)
}
