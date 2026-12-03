import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { VerifyFetch } from '@kurumi/connections/verify'
import { fakeSlack } from '@kurumi/slack-channel/testing'

import { routeSlack } from './candidate-input.ts'
import { type CliDeps, runCli } from './cli.ts'
import { migrateHome } from './home-db.ts'
import { type Origin, placesOf } from './home.ts'
import type { Run, System } from './system.ts'

export const tokens = {
  model: 'sk-ant-oat01-model',
  github: 'github_pat_secret',
  app: 'xapp-1-secret',
  bot: 'xoxb-1-secret',
}

/** GitHub の `GET /user` に答える偽の提供元。登録した値だけが通り、答えるアカウントは値ごとに決める */
export const fakeProvider = () => {
  const accounts = new Map([[tokens.github, 'octocat']])
  const calls: { readonly url: string; readonly authorization: string | null }[] = []
  const fetch: VerifyFetch = async (url, init) => {
    const authorization = init.headers.get('authorization')
    calls.push({ url, authorization })
    const login = accounts.get(authorization?.replace(/^Bearer /, '') ?? '')
    return url === 'https://api.github.com/user' && login !== undefined
      ? Response.json({ login })
      : new Response('{}', { status: 401 })
  }
  return { fetch, calls, accounts }
}

type Result = { code: number; stdout: string; stderr: string }
export type Responder = (r: Run) => Partial<Result> | undefined

export const fakeSystem = (respond: Responder = () => undefined, bun = '/fake/bun') => {
  const calls: Run[] = []
  const clock = { ms: 0, onSleep: (): void => {} }
  const system: System = {
    run: async (r) => {
      calls.push({ cmd: r.cmd, cwd: r.cwd, env: r.env, inherit: r.inherit })
      return { code: 0, stdout: '', stderr: '', ...respond(r) }
    },
    sleep: async (ms) => {
      clock.ms += ms
      clock.onSleep()
    },
    now: () => clock.ms,
    bun,
  }
  return { system, calls, clock }
}

export const schemaBreaks = ['pending', 'unknown', 'changed'] as const

export const breakSchema = (file: string, kind: (typeof schemaBreaks)[number]) => {
  const db = new Database(file)
  if (kind === 'pending')
    db.run(
      'DROP TABLE cli_routes; DROP TABLE rules; DROP TABLE assignments; DROP TABLE egress_hosts; DROP TABLE channels; DROP TABLE agents; DROP TABLE slack_connection; DELETE FROM __drizzle_migrations_instance',
    )
  else if (kind === 'unknown')
    db.run(
      "INSERT INTO __drizzle_migrations_instance (hash, created_at, name) VALUES ('h', 1, '20990101000000_from_the_future')",
    )
  else db.run("UPDATE __drizzle_migrations_instance SET hash = 'edited'")
  db.close()
}

export const moveIntoInstance = (home: string, name: string) => {
  mkdirSync(join(home, 'instances', name), { recursive: true })
  for (const e of [
    'kurumi.db',
    'kurumi.db-wal',
    'kurumi.db-shm',
    'agents',
    'ca',
    'logs',
    'host.lock',
  ])
    if (existsSync(join(home, e))) renameSync(join(home, e), join(home, 'instances', name, e))
}

export const fakeWorktree = '00000000-0000-4000-8000-000000000001'

export const harness = (kind: 'worktree' | 'release' = 'worktree', respond?: Responder) => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-cli-'))
  const systemBun = join(dir, 'system-bun')
  writeFileSync(systemBun, 'fake bun')
  const sys = fakeSystem(respond, systemBun)
  const places = placesOf(join(dir, 'user'))
  const home = kind === 'release' ? places.productionHome : join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const origin: Origin =
    kind === 'release'
      ? { kind: 'release', root: join(dir, 'release'), commit: 'a'.repeat(40) }
      : { kind: 'worktree', root: join(dir, 'code'), worktree: fakeWorktree }
  const slack = fakeSlack()
  const provider = fakeProvider()
  const opened: string[] = []
  const run = async (
    argv: readonly string[],
    values: readonly string[] = [],
    over?: Partial<CliDeps>,
  ) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(argv, {
      origin,
      places,
      homeOverride: home,
      system: sys.system,
      fetch: routeSlack(slack.apiBase, (url, init) =>
        url.startsWith(slack.apiBase) ? fetch(url, init) : provider.fetch(url, init),
      ),
      readValues: async () => [...values],
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      openUrl: async (url) => void opened.push(url),
      declareConnector: async () => {
        throw new Error('this test did not provide a connector declaration')
      },
      fetchConnector: async () => {
        throw new Error('this test did not provide a connector fetch')
      },
      ...over,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const createDb = async (over?: Partial<CliDeps>) => {
    await run(['connection', 'list'], [], over)
    await migrateHome(over?.homeOverride ?? home)
  }
  const releaseOrigin = (): Origin => ({
    kind: 'release',
    root: join(dir, 'release'),
    commit: 'a'.repeat(40),
  })
  const otherWorktree = (): Origin => ({
    kind: 'worktree',
    root: join(dir, 'other'),
    worktree: '00000000-0000-4000-8000-000000000002',
  })
  return {
    dir,
    systemBun,
    releaseOrigin,
    otherWorktree,
    home,
    origin,
    places,
    slack,
    provider,
    opened,
    calls: sys.calls,
    clock: sys.clock,
    run,
    createDb,
    cleanup: () => {
      slack.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
