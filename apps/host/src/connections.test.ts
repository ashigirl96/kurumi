import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { createKey, readKey } from '@kurumi/connections/key'
import { seal, unseal } from '@kurumi/connections/seal'
import {
  ConnectionStore,
  exclusive,
  listConnections,
  readCredential,
} from '@kurumi/connections/store'
import { Effect } from 'effect'
import { z } from 'zod'

import { createBackup, restoreStore } from './backup.ts'
import { breakSchema, fakeWorktree, harness } from './cli-harness.ts'
import { connectionNames, withStore } from './connection-store.ts'
import { type KurumiHome, placesOf } from './home.ts'
import { tryHostLock } from './host-lock.ts'
import { lockSupported, release } from './lock.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => h.cleanup())

const secret = 'sk-test-connection-secret-value'
const dest = 'api.example.test'

const homeOf = (): KurumiHome => ({
  path: h.home,
  id: JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).id,
  owner: { kind: 'worktree', worktree: fakeWorktree },
})
const keyFile = (home = homeOf()) => join(h.places.keys, `${home.id}.key`)
const storeFile = () => join(h.home, 'connections.db')
const addConnection = (name: string, destination = dest, value = secret) =>
  h.run(
    ['connection', 'add', name, '--destination', destination, '--header', 'authorization'],
    [value],
  )
const readStore = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
  withStore(homeOf(), h.places, 'open', effect)

const homeWithAgent = async () => {
  expect((await h.run(['migrate'])).code).toBe(0)
}

describe('connection add', () => {
  test('stores a sealed credential, and never prints or keeps the value in the open', async () => {
    const r = await addConnection('internal', `${dest},other.example.test:8443`)
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain(secret)

    const [connection] = await readStore(listConnections)
    expect(connection).toMatchObject({
      name: 'internal',
      service: dest,
      state: 'usable',
      destinations: [
        {
          host: dest,
          port: 443,
          attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
        },
        { host: 'other.example.test', port: 8443 },
      ],
      routes: {
        cli: {
          destinations: [
            { host: dest, port: 443 },
            { host: 'other.example.test', port: 8443 },
          ],
        },
      },
    })
    expect(JSON.stringify(connection)).not.toContain(secret)

    const bytes = readFileSync(storeFile())
    expect(bytes.includes(secret)).toBe(false)
    const id = connection!.id
    const credential = await readStore(readCredential(id))
    expect(credential).toEqual({ value: secret })
  })

  test('rejects an empty value, a value as an argument, and writes nothing', async () => {
    for (const value of ['', '   ', '\u0007bell'])
      expect((await addConnection('x', dest, value)).code).toBe(1)
    const asArgument = await h.run(
      ['connection', 'add', 'x', '--destination', dest, '--header', 'authorization', secret],
      [secret],
    )
    expect(asArgument.code).toBe(2)
    expect(existsSync(storeFile())).toBe(false)
    expect(existsSync(h.places.keys)).toBe(false)
  })

  test('rejects a name that is taken, an invalid destination and --format without --header', async () => {
    expect((await addConnection('internal')).code).toBe(0)
    const taken = await addConnection('internal')
    expect(taken.code).toBe(1)
    expect(taken.err).toContain('already exists')
    for (const bad of ['http://api.example.test', 'api.example.test:0', 'a b', 'a..b', ''])
      expect((await addConnection('other', bad)).code).toBe(1)
    const noHeader = await h.run([
      'connection',
      'add',
      'o',
      '--destination',
      dest,
      '--format',
      'Token {value}',
    ])
    expect(noHeader.code).toBe(1)
    expect(noHeader.err).toContain('--header')
  })

  test('without --header it reads no value and keeps no credential', async () => {
    let asked = 0
    const r = await h.run(['connection', 'add', 'open', '--destination', dest], [], {
      readValues: async () => (asked++, []),
    })
    expect(r.code).toBe(0)
    expect(asked).toBe(0)
    const [connection] = await readStore(listConnections)
    expect(connection?.destinations[0]?.attach).toBeNull()
    expect(await readStore(readCredential(connection!.id))).toBeNull()
  })

  test('a copy of the Kurumi Home alone cannot open the credential', async () => {
    await addConnection('internal')
    const copy = join(h.dir, 'home-copy')
    cpSync(h.home, copy, { recursive: true })
    const stolen = placesOf(join(h.dir, 'elsewhere'))
    const refused = withStore({ ...homeOf(), path: copy }, stolen, 'create', Effect.void)
    expect(
      String(
        await refused.then(
          () => 'opened',
          (e: unknown) => e,
        ),
      ),
    ).toContain('key file is missing')
    expect(existsSync(stolen.keys)).toBe(false)
  })
})

describe('the key file and the store', () => {
  test('a write command creates the key file (0600 in a 0700 directory) and the store together', async () => {
    await addConnection('internal')
    expect(readKey(keyFile())).toHaveLength(32)
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600)
    expect(statSync(h.places.keys).mode & 0o777).toBe(0o700)
    expect(readdirSync(h.places.keys)).toEqual([`${homeOf().id}.key`])
    expect(existsSync(storeFile())).toBe(true)
  })

  test('the store opens in WAL with a five-second busy timeout and durable commits', async () => {
    await addConnection('internal')
    const pragmas = await readStore(
      Effect.map(ConnectionStore, ({ db }) =>
        ['journal_mode', 'busy_timeout', 'synchronous', 'fullfsync'].map((p) =>
          db.$client.query(`PRAGMA ${p}`).get(),
        ),
      ),
    )
    expect(pragmas).toEqual([
      { journal_mode: 'wal' },
      { timeout: 5000 },
      { synchronous: 2 },
      { fullfsync: 1 },
    ])
  })

  test('no store and a key file: the store is created with that key', async () => {
    await h.run(['connection', 'list'])
    const key = createKey(keyFile())
    await addConnection('internal')
    expect(readKey(keyFile())?.equals(key)).toBe(true)
    expect(await readStore(readCredential((await readStore(listConnections))[0]!.id))).toEqual({
      value: secret,
    })
  })

  test('a store without its key file stops the write commands and creates no new key', async () => {
    await addConnection('internal')
    rmSync(keyFile())
    for (const argv of [
      ['connection', 'add', 'second', '--destination', 'b.example.test'],
      ['migrate'],
      ['migrate'],
    ]) {
      const r = await h.run(argv)
      expect(r.code).toBe(1)
      expect(r.err).toContain('key file is missing')
    }
    expect(existsSync(keyFile())).toBe(false)
  })

  test('a key file that does not match, or is malformed, stops them and is left as it is', async () => {
    await addConnection('internal')
    const wrong = `${'ab'.repeat(32)}\n`
    for (const content of [wrong, 'not a key\n']) {
      writeFileSync(keyFile(), content)
      const r = await h.run(['connection', 'add', 'second', '--destination', 'b.example.test'])
      expect(r.code).toBe(1)
      expect(readFileSync(keyFile(), 'utf8')).toBe(content)
      expect(readdirSync(h.places.keys)).toEqual([`${homeOf().id}.key`])
    }
  })

  test('a key file inside the Kurumi Home is refused', async () => {
    const inside = placesOf(join(h.home, 'user'))
    const r = await h.run(['connection', 'add', 'x', '--destination', dest], [], { places: inside })
    expect(r.code).toBe(1)
    expect(r.err).toContain('inside the Kurumi Home')
    expect(existsSync(join(h.home, 'connections.db'))).toBe(false)
  })

  test('seal and unseal need the same key and the same name', () => {
    const key = createKey(join(h.dir, 'k', 'a.key'))
    const sealed = seal(key, 'connection:a', { value: 'v' })
    expect(unseal(key, 'connection:a', sealed)).toEqual({ value: 'v' })
    expect(() => unseal(key, 'connection:b', sealed)).toThrow()
    expect(() => unseal(createKey(join(h.dir, 'k', 'b.key')), 'connection:a', sealed)).toThrow()
  })

  test('migrate creates a missing store, and the read of names needs no key', async () => {
    expect((await h.run(['migrate'])).code).toBe(0)
    expect(existsSync(storeFile())).toBe(true)
    await addConnection('internal')
    rmSync(keyFile())
    expect([...connectionNames(h.home).values()]).toEqual(['internal'])
  })
})

const cli = join(import.meta.dir, 'cli.ts')
// 並べて起こした bun のプロセスの起動は、負荷の下で既定の 5 秒の枠を超えることがある。
const spawnedTestTimeout = 20_000
const spawnCli = (argv: string[], stdin: string) =>
  Bun.spawn(['bun', '--no-env-file', cli, ...argv], {
    env: { ...process.env, KURUMI_HOME: h.home, KURUMI_USER_HOME: h.places.userHome },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })

test(
  'commands started together in an empty Kurumi Home settle on one id and one key and lose no write',
  async () => {
    const names = Array.from({ length: 6 }, (_, i) => `conn-${i}`)
    const procs = names.map((n) =>
      spawnCli(
        ['connection', 'add', n, '--destination', `${n}.example.test`, '--header', 'authorization'],
        `${secret}-${n}\n`,
      ),
    )
    const codes = await Promise.all(procs.map((p) => p.exited))
    const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()))
    expect(errs.join('')).toBe('')
    expect(codes).toEqual(names.map(() => 0))

    const home = homeOf()
    expect(readdirSync(h.places.keys)).toEqual([`${home.id}.key`])
    expect(readdirSync(h.home).filter((f) => f.startsWith('home.json.'))).toEqual([])
    const found = (await readStore(listConnections)).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )
    expect(found.map((c) => c.name)).toEqual(names)
    for (const c of found)
      expect(await readStore(readCredential(c.id))).toEqual({ value: `${secret}-${c.name}` })
  },
  spawnedTestTimeout,
)

describe('exclusive', () => {
  test('a second holder in the same process waits for the first without stalling it', async () => {
    await addConnection('internal')
    const order: string[] = []
    const first = withStore(
      homeOf(),
      h.places,
      'open',
      exclusive(async () => {
        order.push('first in')
        await Bun.sleep(300)
        order.push('first out')
      }),
    )
    await Bun.sleep(50)
    const second = withStore(
      homeOf(),
      h.places,
      'open',
      exclusive(async () => void order.push('second in')),
    )
    await Promise.all([first, second])
    expect(order).toEqual(['first in', 'first out', 'second in'])
  })

  test('holders in two processes take turns', async () => {
    await addConnection('internal')
    const home = homeOf()
    const script = `
      import { withStore } from ${JSON.stringify(join(import.meta.dir, 'connection-store.ts'))}
      import { exclusive } from '@kurumi/connections/store'
      import { writeFileSync } from 'node:fs'
      const [path, id, keys, marker, ms] = process.argv.slice(1)
      const times = []
      await withStore({ path, id, owner: { kind: 'release' } }, { keys }, 'open', exclusive(async () => {
        times.push(Date.now())
        writeFileSync(marker, 'held')
        await Bun.sleep(Number(ms))
        times.push(Date.now())
      }))
      console.log(JSON.stringify(times))
    `
    const run = (marker: string, ms: number) =>
      Bun.spawn(
        ['bun', '--no-env-file', '-e', script, h.home, home.id, h.places.keys, marker, String(ms)],
        {
          cwd: join(import.meta.dir, '..'),
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
    const markerA = join(h.dir, 'a')
    const a = run(markerA, 600)
    const deadline = Date.now() + 3000
    while (!existsSync(markerA) && Date.now() < deadline) await Bun.sleep(20)
    if (!existsSync(markerA)) {
      a.kill()
      throw new Error(`the first holder never got the lock: ${await new Response(a.stderr).text()}`)
    }
    const b = run(join(h.dir, 'b'), 0)
    const [timesA, timesB] = (
      await Promise.all([a, b].map((p) => new Response(p.stdout).text()))
    ).map((t) => z.array(z.number()).parse(JSON.parse(t)))
    expect(await Promise.all([a.exited, b.exited])).toEqual([0, 0])
    expect(timesB![0]).toBeGreaterThanOrEqual(timesA![1]!)
  })

  test('the DB and the store are both read and written in one process', async () => {
    await homeWithAgent()
    await addConnection('internal')
    const r = await h.run(['assignment', 'add', 'internal', '--cli'])
    expect(r.err).toBe('')
    expect((await h.run(['assignment', 'list'])).out).toContain('internal')
  })
})

describe('assignment', () => {
  test('add --cli routes the Connection destinations, list shows them, remove takes them away', async () => {
    await homeWithAgent()
    await addConnection('internal', `${dest},b.example.test:8443`)
    expect((await h.run(['assignment', 'add', 'internal', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list'])).out).toBe(
      ['kurumi', 'internal', 'ask', `${dest}:443,b.example.test:8443`, '0 rules'].join('\t'),
    )
    expect((await h.run(['assignment', 'add', 'internal', '--cli'])).code).toBe(0)

    expect((await h.run(['assignment', 'remove', 'internal', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list'])).out).toContain('\task\t-\t')
    expect((await h.run(['assignment', 'remove', 'internal'])).code).toBe(0)
    expect((await h.run(['assignment', 'list'])).out).toBe('')
    const again = await h.run(['assignment', 'remove', 'internal'])
    expect(again.code).toBe(1)
  })

  test('a second Connection with the same destination is refused and the first is named', async () => {
    await homeWithAgent()
    await addConnection('first')
    await addConnection('second', `${dest},extra.example.test`)
    await h.run(['assignment', 'add', 'first', '--cli'])
    const r = await h.run(['assignment', 'add', 'second', '--cli'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('first')
    expect(r.err).toContain(`${dest}:443`)
    const rows = (await h.run(['assignment', 'list'])).out.split('\n')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('first')
  })

  test('refuses an unknown Connection or Agent', async () => {
    await homeWithAgent()
    expect((await h.run(['assignment', 'add', 'nothing', '--cli'])).err).toContain(
      'no connection named nothing',
    )
    await addConnection('internal')
    expect((await h.run(['assignment', 'add', 'internal', '--agent', 'ghost'])).err).toContain(
      'no agent named ghost',
    )
  })

  test('the Connection is checked inside the store lock, so one removed meanwhile is not assigned', async () => {
    await homeWithAgent()
    await addConnection('internal')
    let pending: ReturnType<typeof h.run> | undefined
    await readStore(
      Effect.gen(function* () {
        const { db } = yield* ConnectionStore
        yield* exclusive(async () => {
          pending = h.run(['assignment', 'add', 'internal', '--cli'])
          await Bun.sleep(200)
          db.$client.run('DELETE FROM connections')
        })
      }),
    )
    const r = await pending!
    expect(r.code).toBe(1)
    expect(r.err).toContain('no connection named internal')
    expect((await h.run(['assignment', 'list'])).out).toBe('')
  })

  test('completion offers Connection names without the key', async () => {
    await addConnection('internal')
    rmSync(keyFile())
    const { complete } = await import('./completion.ts')
    const sources = {
      connections: [...connectionNames(h.home).values()],
      credentials: [],
    }
    expect(complete(['assignment', 'add', ''], sources)).toEqual(['internal'])
  })
})

const stateOf = async (name: string) =>
  (await readStore(listConnections)).find((c) => c.name === name)?.state
const valueOf = async (name: string) => {
  const found = (await readStore(listConnections)).find((c) => c.name === name)
  return found && (await readStore(readCredential(found.id)))
}

describe('connection list', () => {
  test('shows name, service, state, routes and destinations, and never a value', async () => {
    await addConnection('internal', `${dest},b.example.test:8443`)
    await h.run(['connection', 'add', 'open', '--destination', 'c.example.test'])
    await h.run(['connection', 'stop', 'open'])
    const r = await h.run(['connection', 'list'])
    expect(r.code).toBe(0)
    expect(r.out.split('\n')).toEqual([
      ['internal', dest, 'usable', 'cli', `${dest}:443,b.example.test:8443`].join('\t'),
      ['open', 'c.example.test', 'stopped', 'cli', 'c.example.test:443'].join('\t'),
    ])
    expect(r.out + r.err).not.toContain(secret)
  })

  test('reads a connection that still holds an MCP route as one with no such route', async () => {
    await addConnection('internal', dest)
    await addConnection('docs', 'mcp.example.test')
    const db = new Database(storeFile())
    db.run(
      `UPDATE connections SET routes = '{"mcp":{"url":{"host":"mcp.example.test","port":443,"path":"/mcp"},"protocol":"2025-11-25","tools":{}}}' WHERE name = 'docs'`,
    )
    db.close()
    const r = await h.run(['connection', 'list'])
    expect(r.code).toBe(0)
    expect(r.out.split('\n')).toEqual([
      ['docs', 'mcp.example.test', 'usable', '-', 'mcp.example.test:443'].join('\t'),
      ['internal', dest, 'usable', 'cli', `${dest}:443`].join('\t'),
    ])
    expect((await h.run(['connection', 'remove', 'docs'])).code).toBe(0)
  })

  test('is empty without a store, and creates neither a store nor a key', async () => {
    const r = await h.run(['connection', 'list'])
    expect([r.code, r.out]).toEqual([0, ''])
    expect(existsSync(storeFile())).toBe(false)
    expect(existsSync(h.places.keys)).toBe(false)
  })

  test('with the key file lost it stops and names both ways out', async () => {
    await addConnection('internal')
    rmSync(keyFile())
    const r = await h.run(['connection', 'list'])
    expect(r.code).toBe(1)
    expect(r.err).toContain(`restore the key file at ${keyFile()}`)
    expect(r.err).toContain('kurumi connection discard-credentials --yes')
    expect(existsSync(keyFile())).toBe(false)
  })
})

describe('connection replace', () => {
  test('puts the new value in from the next read, and prints neither value', async () => {
    await addConnection('internal')
    const r = await h.run(['connection', 'replace', 'internal'], ['the-new-value'])
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('the-new-value')
    expect(await valueOf('internal')).toEqual({ value: 'the-new-value' })
    expect(readFileSync(storeFile()).includes('the-new-value')).toBe(false)
  })

  test('refuses an empty value, a control character and a value given as an argument, and changes nothing', async () => {
    await addConnection('internal')
    for (const value of ['', '  ', '\u0007x'])
      expect((await h.run(['connection', 'replace', 'internal'], [value])).code).toBe(1)
    expect((await h.run(['connection', 'replace', 'internal', secret], [secret])).code).toBe(2)
    expect(await valueOf('internal')).toEqual({ value: secret })
  })

  test('brings a Connection back from reconnect, and keeps a stopped one stopped', async () => {
    await addConnection('a')
    await addConnection('b', 'b.example.test')
    rmSync(keyFile())
    expect((await h.run(['connection', 'discard-credentials', '--yes'])).code).toBe(0)
    expect(await stateOf('a')).toBe('reconnect')
    await h.run(['connection', 'replace', 'a'], ['va'])
    expect(await stateOf('a')).toBe('usable')
    await h.run(['connection', 'stop', 'b'])
    await h.run(['connection', 'replace', 'b'], ['vb'])
    expect(await stateOf('b')).toBe('stopped')
  })

  test('refuses an unknown Connection and one that takes no credential', async () => {
    expect((await h.run(['connection', 'replace', 'nothing'], ['v'])).err).toContain(
      'no connection named nothing',
    )
    await h.run(['connection', 'add', 'open', '--destination', dest])
    expect((await h.run(['connection', 'replace', 'open'], ['v'])).err).toContain(
      'takes no credential',
    )
  })

  test('stopped before the value is read, it leaves the store as it was', async () => {
    await addConnection('internal')
    const r = await h.run(['connection', 'replace', 'internal'], [], {
      readValues: async () => {
        throw new Error('interrupted')
      },
    })
    expect(r.code).toBe(1)
    expect(await valueOf('internal')).toEqual({ value: secret })
    expect((await h.run(['connection', 'replace', 'internal'], ['again'])).code).toBe(0)
    expect(await valueOf('internal')).toEqual({ value: 'again' })
  })
})

describe('connection stop and resume', () => {
  test('stop makes the Connection unreadable, resume brings it back, and both can be run again', async () => {
    await addConnection('internal')
    const id = (await readStore(listConnections))[0]!.id
    for (let i = 0; i < 2; i++)
      expect((await h.run(['connection', 'stop', 'internal'])).code).toBe(0)
    expect(await stateOf('internal')).toBe('stopped')
    expect(await readStore(readCredential(id).pipe(Effect.flip)).then((e) => e._tag)).toBe(
      'ConnectionUnavailable',
    )
    for (let i = 0; i < 2; i++)
      expect((await h.run(['connection', 'resume', 'internal'])).code).toBe(0)
    expect(await valueOf('internal')).toEqual({ value: secret })
  })

  test('refuse an unknown Connection', async () => {
    for (const verb of ['stop', 'resume'])
      expect((await h.run(['connection', verb, 'nothing'])).err).toContain(
        'no connection named nothing',
      )
  })
})

describe('connection remove', () => {
  test('removes the Connection and its sealed value', async () => {
    await addConnection('internal')
    expect((await h.run(['connection', 'remove', 'internal'])).code).toBe(0)
    expect(await readStore(listConnections)).toEqual([])
    expect((await h.run(['connection', 'remove', 'internal'])).err).toContain(
      'no connection named internal',
    )
  })

  test('is refused while an Agent uses it, naming the use, and goes through once it is unassigned', async () => {
    await homeWithAgent()
    await addConnection('internal')
    await h.run(['assignment', 'add', 'internal', '--cli'])
    const r = await h.run(['connection', 'remove', 'internal'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('agent kurumi')
    expect(await stateOf('internal')).toBe('usable')
    await h.run(['assignment', 'remove', 'internal'])
    expect((await h.run(['connection', 'remove', 'internal'])).code).toBe(0)
  })

  test('is refused while the DB cannot be read, and removes nothing', async () => {
    await homeWithAgent()
    await addConnection('internal')
    breakSchema(join(h.home, 'kurumi.db'), 'unknown')
    const r = await h.run(['connection', 'remove', 'internal'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('cannot read the DB')
    expect(await stateOf('internal')).toBe('usable')
  })

  test('against an assignment added at the same time, never leaves an Assignment without its Connection', async () => {
    await homeWithAgent()
    for (let round = 0; round < 3; round++) {
      await addConnection(`c${round}`, `c${round}.example.test`)
      const [a, b] = await Promise.all([
        h.run(['assignment', 'add', `c${round}`, '--cli']),
        h.run(['connection', 'remove', `c${round}`]),
      ])
      const assigned = (await h.run(['assignment', 'list'])).out.includes(`c${round}`)
      const exists = (await stateOf(`c${round}`)) !== undefined
      expect(assigned && !exists).toBe(false)
      expect(a.code === 0 || b.code === 0).toBe(true)
    }
  })
})

describe('connection discard-credentials', () => {
  test('needs --yes, and without it changes nothing', async () => {
    await addConnection('internal')
    const r = await h.run(['connection', 'discard-credentials'])
    expect(r.code).toBe(2)
    expect(await valueOf('internal')).toEqual({ value: secret })
  })

  test('works without the old key: values go, names, destinations and Assignments stay, and entering them again works', async () => {
    await homeWithAgent()
    await addConnection('internal')
    await addConnection('second', 'b.example.test')
    await h.run(['connection', 'add', 'open', '--destination', 'c.example.test'])
    await h.run(['assignment', 'add', 'internal', '--cli'])
    const oldKey = readKey(keyFile())!
    for (const lose of [
      () => rmSync(keyFile()),
      () => writeFileSync(keyFile(), `${'ab'.repeat(32)}\n`),
    ]) {
      lose()
      expect((await h.run(['connection', 'list'])).code).toBe(1)
      const r = await h.run(['connection', 'discard-credentials', '--yes'])
      expect(r.code).toBe(0)
      expect(r.out).toContain('kurumi connection replace internal')
      expect(r.out + r.err).not.toContain(secret)
      expect(readKey(keyFile())!.equals(oldKey)).toBe(false)
      expect(statSync(keyFile()).mode & 0o777).toBe(0o600)

      const list = (await h.run(['connection', 'list'])).out.split('\n')
      expect(list.map((l) => l.split('\t').slice(0, 3))).toEqual([
        ['internal', dest, 'reconnect'],
        ['open', 'c.example.test', 'usable'],
        ['second', 'b.example.test', 'reconnect'],
      ])
      expect((await h.run(['assignment', 'list'])).out).toContain('internal')

      await h.run(['connection', 'replace', 'internal'], [secret])
      await h.run(['connection', 'replace', 'second'], [secret])
      expect(await valueOf('internal')).toEqual({ value: secret })
      expect(readFileSync(storeFile()).includes(secret)).toBe(false)
    }
  })

  test('stopped halfway after the key file was replaced, running it again converges', async () => {
    await addConnection('internal')
    writeFileSync(keyFile(), `${'cd'.repeat(32)}\n`)
    expect((await h.run(['connection', 'list'])).code).toBe(1)
    expect((await h.run(['connection', 'discard-credentials', '--yes'])).code).toBe(0)
    expect((await h.run(['connection', 'discard-credentials', '--yes'])).out).toContain(
      'discarded 0',
    )
    expect(await stateOf('internal')).toBe('reconnect')
    expect((await h.run(['connection', 'replace', 'internal'], ['v'])).code).toBe(0)
  })

  test.skipIf(!lockSupported)(
    'is refused while a host runs, names it, and changes neither the store nor the key',
    async () => {
      await homeWithAgent()
      await addConnection('internal')
      const keyBefore = readFileSync(keyFile(), 'utf8')
      const storeBefore = readFileSync(storeFile())
      const fd = tryHostLock(h.home)!
      try {
        const r = await h.run(['connection', 'discard-credentials', '--yes'])
        expect(r.code).toBe(1)
        expect(r.err).toContain('the host is running')
        expect(readFileSync(keyFile(), 'utf8')).toBe(keyBefore)
        expect(readFileSync(storeFile()).equals(storeBefore)).toBe(true)
      } finally {
        release(fd)
      }
      expect((await h.run(['connection', 'discard-credentials', '--yes'])).code).toBe(0)
      const free = tryHostLock(h.home)
      expect(free).toBeDefined()
      release(free!)
    },
  )

  test('with no store it does nothing, and a key file inside the Kurumi Home is refused', async () => {
    const none = await h.run(['connection', 'discard-credentials', '--yes'])
    expect([none.code, none.out]).toEqual([0, 'discarded 0 credentials under a new key'])
    expect(existsSync(h.places.keys)).toBe(false)
    const inside = placesOf(join(h.home, 'user'))
    const r = await h.run(['connection', 'discard-credentials', '--yes'], [], { places: inside })
    expect(r.code).toBe(1)
    expect(r.err).toContain('inside the Kurumi Home')
  })
})

test(
  'commands run together lose no write',
  async () => {
    for (const n of ['a', 'b', 'c'])
      expect(
        await spawnCli(
          [
            'connection',
            'add',
            n,
            '--destination',
            `${n}.example.test`,
            '--header',
            'authorization',
          ],
          `${secret}\n`,
        ).exited,
      ).toBe(0)
    const procs = [
      spawnCli(['connection', 'replace', 'a'], 'value-a\n'),
      spawnCli(['connection', 'replace', 'b'], 'value-b\n'),
      spawnCli(['connection', 'stop', 'c'], ''),
      spawnCli(['connection', 'add', 'd', '--destination', 'd.example.test'], ''),
    ]
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0])
    expect(await valueOf('a')).toEqual({ value: 'value-a' })
    expect(await valueOf('b')).toEqual({ value: 'value-b' })
    expect(await stateOf('c')).toBe('stopped')
    expect(await stateOf('d')).toBe('usable')
  },
  spawnedTestTimeout,
)

describe('backup', () => {
  const stamp = { now: 0, previous: undefined, commit: 'a'.repeat(40) }

  test('keeps the store but not the key, and a store restored from it opens with the same key', async () => {
    await addConnection('internal')
    const backup = createBackup(h.home, stamp)
    expect(readdirSync(backup)).toEqual(['connections.db'])
    expect(readFileSync(join(backup, 'connections.db')).includes(secret)).toBe(false)

    await h.run(['connection', 'replace', 'internal'], ['changed-after-backup'])
    await addConnection('later', 'later.example.test')
    restoreStore(h.home, backup)
    expect((await readStore(listConnections)).map((c) => c.name)).toEqual(['internal'])
    expect(await valueOf('internal')).toEqual({ value: secret })
    expect((await h.run(['connection', 'replace', 'internal'], ['v2'])).code).toBe(0)
    const sqlite = new Database(storeFile(), { readonly: true })
    expect(sqlite.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    sqlite.close()
  })

  test('restoring a backup taken before the store existed removes the store, and keeps the key', async () => {
    await h.run(['connection', 'list'])
    const backup = createBackup(h.home, stamp)
    await addConnection('internal')
    restoreStore(h.home, backup)
    expect(existsSync(storeFile())).toBe(false)
    expect(existsSync(keyFile())).toBe(true)
    expect((await addConnection('internal')).code).toBe(0)
  })
})
