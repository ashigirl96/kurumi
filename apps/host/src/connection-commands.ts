import type { Attachment, HostPort } from '@kurumi/connections/model'
import { addConnection } from '@kurumi/connections/store'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { withStore } from './connection-store.ts'
import { nameRule } from './names.ts'
import { UserError } from './user-error.ts'

export const connectionCommands = {
  'connection add': {
    words: ['connection', 'add'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      { name: 'destination', value: { kind: 'text' }, required: true },
      { name: 'header', value: { kind: 'text' } },
      { name: 'format', value: { kind: 'text' } },
    ],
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
const parseDestinations = (raw: string) => {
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

const parseSecret = (lines: readonly string[]) => {
  const value = (lines[0] ?? '').trim()
  if (value === '') throw new UserError('the value is empty')
  if (/\p{Cc}/u.test(value)) throw new UserError('the value has a control character')
  return value
}

export const connectionHandlers = {
  'connection add': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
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
} satisfies Record<string, Handler>
