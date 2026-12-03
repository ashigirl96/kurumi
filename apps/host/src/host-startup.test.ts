import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentImageTag } from '@kurumi/agent-runtime/sandbox'

import { breakSchema, schemaBreaks, tokens } from './cli-harness.ts'
import { exitCodes } from './exit-codes.ts'
import {
  addConnections,
  assignConnections,
  closeHarness,
  configureAgent,
  configureInstance,
  createInstance,
  openHarness,
  ready,
  setupBase,
  start,
  stderrOf,
} from './host-test-kit.ts'
import { lockSupported, release, tryLock } from './lock.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

describe.skipIf(!lockSupported)('host startup', () => {
  test('a missing instance, an instance with no Slack app and a Slack app with no Slack user exit with the config code', async () => {
    await setupBase()
    expect(await start('nope').exited).toBe(exitCodes.config)

    await h.run(['instance', 'create', 'bare'])
    expect(await start('bare').exited).toBe(exitCodes.config)

    await h.run(['instance', 'create', 'nouser'])
    await configureAgent('nouser', 'kurumi', 'app-a')
    expect(await start('nouser').exited).toBe(exitCodes.config)
  })

  test('an instance with two agents starts, even when one has no Slack app and no settings', async () => {
    await setupBase()
    await createInstance('dev', 'app-a')
    await configureAgent('dev', 'work', 'app-b')
    await h.run(['agent', 'set', 'dev', '--agent', 'idle'])
    await ready(start('dev'))
  })

  test('an agent with a Slack app but no git name exits with the config code and names the agent', async () => {
    await setupBase()
    await createInstance('dev', 'app-a')
    await h.run(['agent', 'set', 'dev', '--agent', 'work', '--slack-app', 'app-b'])
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('agent work')
  })

  test('a home the host may not open exits with the config code and is never created', async () => {
    const stray = join(h.dir, 'stray')
    mkdirSync(stray)
    writeFileSync(join(stray, 'note.txt'), '{}')
    await h.run(['instance', 'create', 'dev'])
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
      const child = start('dev', { config: c })
      expect(await child.exited).toBe(exitCodes.config)
    }
    for (const path of ['missing', 'empty-dir', 'stray'])
      expect(existsSync(join(h.dir, path, 'home.json'))).toBe(false)
    expect(existsSync(h.places.productionHome)).toBe(false)
  })

  for (const kind of schemaBreaks)
    test(`a ${kind} migration exits with the config code until kurumi migrate fixes it`, async () => {
      await setupBase()
      await createInstance('dev')
      breakSchema(join(h.home, 'instances/dev/kurumi.db'), kind)
      const child = start('dev')
      expect(await child.exited).toBe(exitCodes.config)
      expect(await stderrOf(child)).toContain('does not match this code')
      if (kind !== 'pending') return
      expect((await h.run(['migrate'])).code).toBe(0)
      await configureInstance('dev', 'app-a')
      await ready(start('dev'))
    })

  test('an agent without its config directory exits with the config code until kurumi migrate makes it', async () => {
    await setupBase()
    await createInstance('dev')
    rmSync(join(h.home, 'instances/dev/agents/kurumi/config'), { recursive: true })
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('kurumi migrate')
    expect((await h.run(['migrate'])).code).toBe(0)
    await ready(start('dev'))
  })

  test('a name that breaks the rule exits with the config code', async () => {
    expect(await start('../x').exited).toBe(exitCodes.config)
  })

  test('an agent with no model Connection, or one that is off the CLI route, exits with the config code and names the agent', async () => {
    await setupBase()
    await createInstance('dev')
    expect((await h.run(['assignment', 'remove', 'dev', 'claude', '--cli'])).code).toBe(0)
    const offRoute = start('dev')
    expect(await offRoute.exited).toBe(exitCodes.config)
    expect(await stderrOf(offRoute)).toContain('agent kurumi')
    expect((await h.run(['assignment', 'remove', 'dev', 'claude'])).code).toBe(0)
    const none = start('dev')
    expect(await none.exited).toBe(exitCodes.config)
    const message = await stderrOf(none)
    expect(message).toContain('agent kurumi')
    expect(message).toContain('--from anthropic')
    expect((await h.run(['assignment', 'add', 'dev', 'claude', '--cli', '--allow'])).code).toBe(0)
    await ready(start('dev'))
  })

  test('an assignment or a Slack app that is not in the store exits with the credential code', async () => {
    await setupBase()
    await createInstance('dev')
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'))
    db.run("INSERT INTO assignments VALUES ('kurumi', 'gone', 'allow')")
    db.close()
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.credential)
    expect(await stderrOf(child)).toContain('agent kurumi')
  })

  test('a host does not start while an update holds the lock, and writes its release when it runs', async () => {
    await setupBase()
    await createInstance('dev')
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start('dev').exited).toBe(exitCodes.lock)
    release(fd)
    await ready(start('dev'))
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe('worktree')
  })

  test('a host refused for a running update has taken its host lock before it looked', async () => {
    await setupBase()
    await createInstance('dev')
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start('dev').exited).toBe(exitCodes.lock)
    release(fd)
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe('worktree')
  })

  test('a development host runs the image of its own Dockerfile hash', async () => {
    await setupBase()
    await createInstance('dev')
    const child = start('dev')
    const { value } = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe(`ready ${agentImageTag()}`)
  })

  test('a second host on the same instance exits with the lock code and the first keeps running', async () => {
    await setupBase()
    await createInstance('dev')
    const first = start('dev')
    await ready(first)
    expect(await start('dev').exited).toBe(exitCodes.lock)
    expect(first.killed).toBe(false)
    await Bun.sleep(500)
    expect(await start('dev').exited).toBe(exitCodes.lock)
  })

  test('instances with different Slack apps run side by side', async () => {
    await setupBase()
    await createInstance('prod', 'app-a')
    await createInstance('dev', 'app-b')
    await ready(start('prod'))
    await ready(start('dev'))
  })

  test('a second instance on the same Slack app exits with the Slack app code and the first keeps running', async () => {
    await setupBase()
    await createInstance('prod')
    await createInstance('dev')
    const first = start('prod')
    await ready(first)
    const second = start('dev')
    expect(await second.exited).toBe(exitCodes.slackApp)
    expect(await stderrOf(second)).toContain('app-a')
    expect(first.killed).toBe(false)
  })

  test('two Kurumi Homes of one user cannot run the same Slack app at once', async () => {
    await setupBase()
    await createInstance('prod')
    const other = { origin: h.otherWorktree(), homeOverride: join(h.dir, 'home2') }
    const run = (argv: readonly string[], values: readonly string[] = []) =>
      h.run(argv, values, other)
    await addConnections(run)
    h.slack.identity.botId = 'B1'
    await run(
      ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
      [tokens.app, tokens.bot],
    )
    await run(['instance', 'create', 'dev'])
    await run([
      'agent',
      'set',
      'dev',
      '--git-name',
      'K',
      '--git-email',
      'k@example.com',
      '--slack-app',
      'app-a',
    ])
    await assignConnections('dev', 'kurumi', run)
    await run(['instance', 'set', 'dev', '--slack-user', 'U1'])
    const first = start('prod')
    await ready(first)
    const second = start('dev', {
      config: { origin: other.origin, places: h.places, homePath: other.homeOverride },
    })
    expect(await second.exited).toBe(exitCodes.slackApp)
    expect(await stderrOf(second)).toContain('app-a')
    expect(first.killed).toBe(false)
  })

  test('an instance can be started again right after kill -9', async () => {
    await setupBase()
    await createInstance('prod')
    const first = start('prod')
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start('prod'))
  })

  test('the Slack app can be taken by another instance right after kill -9', async () => {
    await setupBase()
    await createInstance('prod')
    await createInstance('dev')
    const first = start('prod')
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start('dev'))
  })

  test('another process can read and write the instance DB while the host holds it', async () => {
    await setupBase()
    await createInstance('dev')
    await ready(start('dev'))
    const reader = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    expect(
      reader.query("select count(*) as n from sqlite_master where name = 'sessions'").get(),
    ).toEqual({ n: 1 })
    reader.close()
    expect((await h.run(['agent', 'set', 'dev', '--model', 'sonnet'])).code).toBe(0)
    expect((await h.run(['instance', 'show', 'dev'])).out).toContain('model: sonnet')
    expect((await h.run(['instance', 'list'])).out).toBe('dev\trunning')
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
    await createInstance('prod')
    const child = start('prod')
    expect(await child.exited).toBe(exitCodes.image)
    expect(await stderrOf(child)).toContain('kurumi update')

    recordImage('sha256:0123abcd')
    const running = start('prod')
    const { value } = await running.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe('ready sha256:0123abcd')
  })

  test('write commands of another release are refused while the host runs, and pass once it is killed', async () => {
    await setupBase()
    await createInstance('dev')
    recordImage('sha256:0123abcd')
    const host = start('dev')
    await ready(host)
    const commit = 'a'.repeat(40)
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe(commit)

    const elsewhere = {
      origin: { kind: 'release', root: h.origin.root, commit: 'b'.repeat(40) },
    } as const
    const refused = await h.run(['agent', 'set', 'dev', '--model', 'opus'], [], elsewhere)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(commit)
    expect(refused.err).toContain('b'.repeat(40))
    expect((await h.run(['instance', 'list'], [], elsewhere)).code).toBe(0)
    expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'])).code).toBe(0)

    host.kill('SIGKILL')
    await host.exited
    expect((await h.run(['agent', 'set', 'dev', '--model', 'sonnet'], [], elsewhere)).code).toBe(0)
  })
})
