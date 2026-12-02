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

import { fakeWorktree, harness } from './cli-harness.ts'
import { connectionNames, withStore } from './connection-store.ts'
import { type KurumiHome, placesOf } from './home.ts'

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

const instanceWithAgent = async () => {
  expect((await h.run(['instance', 'create', 'dev'])).code).toBe(0)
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

  test('no store and a key file: the store is created with that key', async () => {
    await h.run(['instance', 'list'])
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
      ['instance', 'create', 'dev'],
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
const spawnCli = (argv: string[], stdin: string) =>
  Bun.spawn(['bun', '--no-env-file', cli, ...argv], {
    env: { ...process.env, KURUMI_HOME: h.home, KURUMI_USER_HOME: h.places.userHome },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })

test('commands started together in an empty Kurumi Home settle on one id and one key and lose no write', async () => {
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
  const found = (await readStore(listConnections)).toSorted((a, b) => a.name.localeCompare(b.name))
  expect(found.map((c) => c.name)).toEqual(names)
  for (const c of found)
    expect(await readStore(readCredential(c.id))).toEqual({ value: `${secret}-${c.name}` })
})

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

  test('the Instance DB and the store are both read and written in one process', async () => {
    await instanceWithAgent()
    await addConnection('internal')
    const r = await h.run(['assignment', 'add', 'dev', 'internal', '--cli'])
    expect(r.err).toBe('')
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('internal')
  })
})

describe('assignment', () => {
  test('add --cli routes the Connection destinations, list shows them, remove takes them away', async () => {
    await instanceWithAgent()
    await addConnection('internal', `${dest},b.example.test:8443`)
    expect((await h.run(['assignment', 'add', 'dev', 'internal', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toBe(
      ['kurumi', 'internal', 'allow', `${dest}:443,b.example.test:8443`, '0 rules'].join('\t'),
    )
    expect((await h.run(['assignment', 'add', 'dev', 'internal', '--cli'])).code).toBe(0)

    expect((await h.run(['assignment', 'remove', 'dev', 'internal', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('\tallow\t-\t')
    expect((await h.run(['assignment', 'remove', 'dev', 'internal'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toBe('')
    const again = await h.run(['assignment', 'remove', 'dev', 'internal'])
    expect(again.code).toBe(1)
  })

  test('a second Connection with the same destination is refused and the first is named', async () => {
    await instanceWithAgent()
    await addConnection('first')
    await addConnection('second', `${dest},extra.example.test`)
    await h.run(['assignment', 'add', 'dev', 'first', '--cli'])
    const r = await h.run(['assignment', 'add', 'dev', 'second', '--cli'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('first')
    expect(r.err).toContain(`${dest}:443`)
    const rows = (await h.run(['assignment', 'list', 'dev'])).out.split('\n')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('first')
  })

  test('refuses an unknown Connection, Agent or Instance', async () => {
    await instanceWithAgent()
    expect((await h.run(['assignment', 'add', 'dev', 'nothing', '--cli'])).err).toContain(
      'no connection named nothing',
    )
    await addConnection('internal')
    expect(
      (await h.run(['assignment', 'add', 'dev', 'internal', '--agent', 'ghost'])).err,
    ).toContain('no agent named ghost')
    expect((await h.run(['assignment', 'add', 'nope', 'internal'])).code).toBe(1)
  })

  test('the Connection is checked inside the store lock, so one removed meanwhile is not assigned', async () => {
    await instanceWithAgent()
    await addConnection('internal')
    let pending: ReturnType<typeof h.run> | undefined
    await readStore(
      Effect.gen(function* () {
        const { db } = yield* ConnectionStore
        yield* exclusive(async () => {
          pending = h.run(['assignment', 'add', 'dev', 'internal', '--cli'])
          await Bun.sleep(200)
          db.$client.run('DELETE FROM connections')
        })
      }),
    )
    const r = await pending!
    expect(r.code).toBe(1)
    expect(r.err).toContain('no connection named internal')
    expect((await h.run(['assignment', 'list', 'dev'])).out).toBe('')
  })

  test('instance create --from copies the Assignments and CLI routes', async () => {
    await instanceWithAgent()
    await addConnection('internal')
    await h.run(['assignment', 'add', 'dev', 'internal', '--cli'])
    expect((await h.run(['instance', 'create', 'prod', '--from', 'dev'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'prod'])).out).toBe(
      (await h.run(['assignment', 'list', 'dev'])).out,
    )
  })

  test('completion offers Connection names without the key', async () => {
    await addConnection('internal')
    rmSync(keyFile())
    const { complete } = await import('./completion.ts')
    const sources = {
      instances: ['dev'],
      connections: [...connectionNames(h.home).values()],
      credentials: [],
    }
    expect(complete(['assignment', 'add', 'dev', ''], sources)).toEqual(['internal'])
  })
})
