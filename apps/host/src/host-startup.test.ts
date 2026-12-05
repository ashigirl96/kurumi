import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentImageTag } from '@kurumi/agent-runtime/sandbox/agent-sandbox'
import { exitCodes } from '@kurumi/home/exit-codes'
import { lockSupported, release, tryLock } from '@kurumi/home/lock'

import { breakSchema, schemaBreaks } from './cli-harness.ts'
import {
  addConnections,
  closeHarness,
  configureAgent,
  configureHome,
  createHome,
  openHarness,
  ready,
  register,
  setupBase,
  start,
  stderrOf,
} from './host-test-kit.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

const secondHome = async (app: string, botId: string) => {
  const over = { origin: h.otherWorktree(), homeOverride: join(h.dir, 'home2') }
  const run: typeof h.run = (argv, values) => h.run(argv, values, over)
  await addConnections(run)
  await register(app, { teamId: 'T1', botId }, run)
  await run(['migrate'])
  await configureHome(app, run)
  return { origin: over.origin, places: h.places, homePath: over.homeOverride }
}

describe.skipIf(!lockSupported)('host startup', () => {
  test('a home with no DB, an agent with no Slack app and a Slack app with no Slack user exit with the config code', async () => {
    await setupBase()
    expect(await start().exited).toBe(exitCodes.config)

    await h.run(['migrate'])
    expect(await start().exited).toBe(exitCodes.config)

    await configureAgent('kurumi', 'app-a')
    expect(await start().exited).toBe(exitCodes.config)
  })

  test('a home with two agents starts, even when one has no Slack app and no settings', async () => {
    await setupBase()
    await createHome('app-a')
    await configureAgent('work', 'app-b')
    await h.run(['agent', 'set', '--agent', 'idle'])
    await ready(start())
  })

  test('an agent with a Slack app but no git name exits with the config code and names the agent', async () => {
    await setupBase()
    await createHome('app-a')
    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'app-b'])
    const child = start()
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('agent work')
  })

  test('a home the host may not open exits with the config code and is never created', async () => {
    const stray = join(h.dir, 'stray')
    mkdirSync(stray)
    writeFileSync(join(stray, 'note.txt'), '{}')
    await h.run(['migrate'])
    const config = (origin: object, homePath: string) => ({ origin, places: h.places, homePath })
    const cases = [
      config(h.origin, join(h.dir, 'missing')),
      config(h.origin, join(h.dir, 'empty-dir')),
      config(h.otherWorktree(), h.home),
      config(h.releaseOrigin(), h.home),
      config(h.origin, stray),
      config(h.origin, h.places.productionHome),
    ]
    mkdirSync(join(h.dir, 'empty-dir'))
    for (const c of cases) {
      const child = start({ config: c })
      expect(await child.exited).toBe(exitCodes.config)
    }
    for (const path of ['missing', 'empty-dir', 'stray'])
      expect(existsSync(join(h.dir, path, 'home.json'))).toBe(false)
    expect(existsSync(h.places.productionHome)).toBe(false)
  })

  for (const kind of schemaBreaks)
    test(`a ${kind} migration exits with the config code until kurumi migrate fixes it`, async () => {
      await setupBase()
      await createHome()
      breakSchema(join(h.home, 'kurumi.db'), kind)
      const child = start()
      expect(await child.exited).toBe(exitCodes.config)
      expect(await stderrOf(child)).toContain('does not match this code')
      if (kind !== 'pending') return
      expect((await h.run(['migrate'])).code).toBe(0)
      await configureHome('app-a')
      await ready(start())
    })

  test('an agent without its config directory exits with the config code until kurumi migrate makes it', async () => {
    await setupBase()
    await createHome()
    rmSync(join(h.home, 'agents/kurumi/config'), { recursive: true })
    const child = start()
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('kurumi migrate')
    expect((await h.run(['migrate'])).code).toBe(0)
    await ready(start())
  })

  test('an agent with no model Connection, or one that is off the CLI route, exits with the config code and names the agent', async () => {
    await setupBase()
    await createHome()
    expect((await h.run(['assignment', 'remove', 'claude', '--cli'])).code).toBe(0)
    const offRoute = start()
    expect(await offRoute.exited).toBe(exitCodes.config)
    expect(await stderrOf(offRoute)).toContain('agent kurumi')
    expect((await h.run(['assignment', 'remove', 'claude'])).code).toBe(0)
    const none = start()
    expect(await none.exited).toBe(exitCodes.config)
    const message = await stderrOf(none)
    expect(message).toContain('agent kurumi')
    expect(message).toContain('--from anthropic')
    expect((await h.run(['assignment', 'add', 'claude', '--cli', '--allow'])).code).toBe(0)
    await ready(start())
  })

  test('an assignment or a Slack app that is not in the store exits with the credential code', async () => {
    await setupBase()
    await createHome()
    const db = new Database(join(h.home, 'kurumi.db'))
    db.run("INSERT INTO assignments VALUES ('kurumi', 'gone', 'allow')")
    db.close()
    const child = start()
    expect(await child.exited).toBe(exitCodes.credential)
    expect(await stderrOf(child)).toContain('agent kurumi')
  })

  test('a host does not start while an update holds the lock, and writes its release when it runs', async () => {
    await setupBase()
    await createHome()
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start().exited).toBe(exitCodes.lock)
    release(fd)
    await ready(start())
    expect(readFileSync(join(h.home, 'host.lock'), 'utf8')).toBe('worktree')
  })

  test('a host refused for a running update has taken its host lock before it looked', async () => {
    await setupBase()
    await createHome()
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start().exited).toBe(exitCodes.lock)
    release(fd)
    expect(readFileSync(join(h.home, 'host.lock'), 'utf8')).toBe('worktree')
  })

  test('a development host runs the image of its own build context hash', async () => {
    await setupBase()
    await createHome()
    const child = start()
    const { value } = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe(`ready ${agentImageTag()}`)
  })

  test('a second host on the same Kurumi Home exits with the lock code and the first keeps running', async () => {
    await setupBase()
    await createHome()
    const first = start()
    await ready(first)
    expect(await start().exited).toBe(exitCodes.lock)
    expect(first.killed).toBe(false)
    await Bun.sleep(500)
    expect(await start().exited).toBe(exitCodes.lock)
  })

  test('Kurumi Homes with different Slack apps run side by side', async () => {
    await setupBase()
    await createHome('app-a')
    const second = await secondHome('app-b', 'B2')
    await ready(start())
    await ready(start({ config: second }))
  })

  test('two Kurumi Homes of one user cannot run the same Slack app at once', async () => {
    await setupBase()
    await createHome()
    const second = await secondHome('app-a', 'B1')
    const first = start()
    await ready(first)
    const refused = start({ config: second })
    expect(await refused.exited).toBe(exitCodes.slackApp)
    expect(await stderrOf(refused)).toContain('app-a')
    expect(first.killed).toBe(false)
  })

  test('a host can be started again right after kill -9', async () => {
    await setupBase()
    await createHome()
    const first = start()
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start())
  })

  test('the Slack app can be taken by another Kurumi Home right after kill -9', async () => {
    await setupBase()
    await createHome()
    const second = await secondHome('app-a', 'B1')
    const first = start()
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start({ config: second }))
  })

  test('another process can read and write the DB while the host holds it', async () => {
    await setupBase()
    await createHome()
    await ready(start())
    const reader = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(
      reader.query("select count(*) as n from sqlite_master where name = 'sessions'").get(),
    ).toEqual({ n: 1 })
    reader.close()
    expect((await h.run(['agent', 'set', '--model', 'sonnet'])).code).toBe(0)
    expect((await h.run(['show'])).out).toContain('model: sonnet')
    expect((await h.run(['show'])).out).toStartWith('host: running')
  })
})

const recordImage = (id: string) => {
  mkdirSync(join(h.home, 'images'), { recursive: true })
  writeFileSync(join(h.home, 'images', 'a'.repeat(40)), `${id}\n`)
  writeFileSync(join(h.home, 'images', `${'a'.repeat(40)}.connector`), `${id}\n`)
}

describe.skipIf(!lockSupported)('host release', () => {
  beforeEach(() => {
    h.cleanup()
    h = openHarness('release')
  })

  test('a release host runs the recorded image ID, and without a record exits with the image code', async () => {
    await setupBase()
    await createHome()
    const child = start()
    expect(await child.exited).toBe(exitCodes.image)
    expect(await stderrOf(child)).toContain('kurumi update')

    recordImage('sha256:0123abcd')
    const running = start()
    const { value } = await running.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe('ready sha256:0123abcd')
  })

  test('write commands of another release are refused while the host runs, and pass once it is killed', async () => {
    await setupBase()
    await createHome()
    recordImage('sha256:0123abcd')
    const host = start()
    await ready(host)
    const commit = 'a'.repeat(40)
    expect(readFileSync(join(h.home, 'host.lock'), 'utf8')).toBe(commit)

    const elsewhere = {
      origin: { kind: 'release', root: h.origin.root, commit: 'b'.repeat(40) },
    } as const
    const refused = await h.run(['agent', 'set', '--model', 'opus'], [], elsewhere)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(commit)
    expect(refused.err).toContain('b'.repeat(40))
    expect((await h.run(['show'], [], elsewhere)).code).toBe(0)
    expect((await h.run(['agent', 'set', '--model', 'opus'])).code).toBe(0)

    host.kill('SIGKILL')
    await host.exited
    expect((await h.run(['agent', 'set', '--model', 'sonnet'], [], elsewhere)).code).toBe(0)
  })
})
