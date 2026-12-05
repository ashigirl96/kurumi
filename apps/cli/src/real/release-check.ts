import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { fakeSlack } from '@kurumi/slack-channel/testing'

import { hostLabel } from '../launch-agent.ts'

const repo = resolve(import.meta.dir, '../../../..')
const tag = `kcheck-${randomBytes(3).toString('hex')}`
const uid = process.getuid!()
const gitIdentity = ['-c', 'user.name=Kurumi', '-c', 'user.email=kurumi-check@example.invalid']
const modelTokenRef = 'op://Kurumi/dev-claude-code/token'
const bun = process.execPath

const onlyIndex = process.argv.indexOf('--only')
const only = onlyIndex === -1 ? undefined : Number(process.argv[onlyIndex + 1])
const fromIndex = process.argv.indexOf('--from')
const from = fromIndex === -1 ? undefined : process.argv[fromIndex + 1]
const wants = (n: number) => only === undefined || only === n

delete process.env.KURUMI_HOME
delete process.env.KURUMI_USER_HOME

const t0 = Date.now()
const secrets: string[] = []
const scrub = (text: string) => secrets.reduce((s, v) => s.replaceAll(v, '***'), text)
const log = (line: string) =>
  console.log(`[+${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${scrub(line)}`)
const tail = (text: string, n = 12) => text.trim().split('\n').slice(-n).join('\n')

const base = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-release-check-')))
const bare = join(base, 'bare.git')
const clone = join(base, 'clone')
const root1 = join(base, 'root1')
const homeOf = (root: string) => join(root, '.kurumi')
const wrapperOf = (root: string) => join(root, '.local/bin/kurumi')
const currentOf = (root: string) => join(root, '.local/share/kurumi/current')
const releasesOf = (root: string) => join(root, '.local/share/kurumi/releases')
const hostLogOf = (root: string) => join(homeOf(root), 'logs/host.log')
const homeIdOf = (root: string) => String(readJson(join(homeOf(root), 'home.json')).id)
const labelOf = (root: string) => hostLabel(homeIdOf(root))

type Result = { code: number; stdout: string; stderr: string; ms: number }

const run = async (
  cmd: readonly string[],
  opts: {
    cwd?: string
    env?: Record<string, string>
    stdin?: string
    expect?: readonly number[] | 'any'
    show?: boolean
  } = {},
): Promise<Result> => {
  const started = Date.now()
  log(`$ ${cmd.join(' ')}${opts.cwd ? `   (in ${opts.cwd})` : ''}`)
  const proc = Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin === undefined ? 'ignore' : Buffer.from(opts.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const ms = Date.now() - started
  const expected = opts.expect ?? [0]
  const ok = expected === 'any' || expected.includes(code)
  log(`  exit ${code} in ${(ms / 1000).toFixed(2)}s${ok ? '' : '  (UNEXPECTED)'}`)
  if (!ok || opts.show) {
    const out = tail(`${stdout}\n${stderr}`, 40)
    if (out) log(`  | ${out.replaceAll('\n', '\n  | ')}`)
  }
  if (!ok) throw new Error(`${cmd.join(' ')} exited ${code}: ${tail(stderr || stdout, 5)}`)
  return { code, stdout, stderr, ms }
}

const until = async (what: string, timeoutMs: number, done: () => boolean | Promise<boolean>) => {
  const started = Date.now()
  while (!(await done())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(250)
  }
  return Date.now() - started
}

const expectThat = (condition: unknown, message: string) => {
  if (!condition) throw new Error(`expected ${message}`)
}

const git = (cwd: string, ...args: string[]) => run(['git', ...gitIdentity, ...args], { cwd })

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const current = (root: string) => basename(readlinkSync(currentOf(root)))
const loadedPid = async (root: string) => {
  const r = await run(['launchctl', 'print', `gui/${uid}/${labelOf(root)}`], { expect: 'any' })
  return r.code === 0 ? (/\bpid = (\d+)/.exec(r.stdout)?.[1] ?? 'loaded-no-pid') : undefined
}
const connectedCount = (root: string) =>
  (readFileSync(hostLogOf(root), 'utf8').match(/"event":"connected"/g) ?? []).length

const migrationRows = (dbPath: string) => {
  const db = new Database(dbPath, { readonly: true })
  try {
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%migrations%' ORDER BY name",
      )
      .all()
    return JSON.stringify(tables.map((t) => db.query(`SELECT * FROM "${t.name}"`).all()))
  } finally {
    db.close()
  }
}

const results: { name: string; ok: boolean; seconds: number; notes: string[] }[] = []
const step = async (n: number, name: string, fn: (note: (s: string) => void) => Promise<void>) => {
  const notes: string[] = []
  const started = Date.now()
  log(`===== step ${n}: ${name}`)
  let ok = true
  try {
    await fn((s) => {
      notes.push(s)
      log(`  note: ${s}`)
    })
  } catch (e) {
    ok = false
    notes.push(`FAILED: ${e instanceof Error ? e.message : String(e)}`)
    log(`  FAILED: ${e instanceof Error ? e.message : String(e)}`)
  }
  results.push({ name: `${n}. ${name}`, ok, seconds: (Date.now() - started) / 1000, notes })
  return ok
}

let cleaned = false
const cleanup = async () => {
  if (cleaned) return
  cleaned = true
  log('===== cleanup')
  const removed: string[] = []
  const record = join(homeOf(root1), 'home.json')
  const id = existsSync(record) ? homeIdOf(root1) : ''
  if (id !== '') {
    const agent = hostLabel(id)
    const r = await run(['launchctl', 'bootout', `gui/${uid}/${agent}`], { expect: 'any' })
    if (r.code === 0) removed.push(`launchd ${agent}`)
    const relay = `kurumi-relay-${id}`
    if ((await run(['docker', 'rm', '-f', relay], { expect: 'any' })).stdout.trim() !== '')
      removed.push(`docker relay ${relay}`)
    for (const label of [`kurumi.agent=${id}`, `kurumi.relay=${id}`]) {
      const containers = (
        await run(['docker', 'ps', '-aq', '--filter', `label=${label}`], { expect: 'any' })
      ).stdout
        .split('\n')
        .filter(Boolean)
      if (containers.length > 0) {
        await run(['docker', 'rm', '-f', ...containers], { expect: 'any' })
        removed.push(`docker containers ${label} x${containers.length}`)
      }
      const networks = (
        await run(['docker', 'network', 'ls', '-q', '--filter', `label=${label}`], {
          expect: 'any',
        })
      ).stdout
        .split('\n')
        .filter(Boolean)
      if (networks.length > 0) {
        await run(['docker', 'network', 'rm', ...networks], { expect: 'any' })
        removed.push(`docker networks ${label} x${networks.length}`)
      }
    }
  }
  slack.stop()
  await run(['chmod', '-R', 'u+w', base], { expect: 'any' })
  await run(['rm', '-rf', base], { expect: 'any' })
  removed.push(`temp dir ${base}`)
  log(`cleaned: ${removed.join('; ') || 'nothing'}`)
}

const slack = fakeSlack()
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => void cleanup().then(() => process.exit(130)))

let dmCount = 0
const askAndWait = async (note: (s: string) => void, what: string) => {
  const before = slack.posts.length
  dmCount += 1
  slack.send({
    type: 'events_api',
    envelope_id: `e${dmCount}`,
    payload: {
      event: {
        type: 'message',
        user: 'U1',
        text: 'Reply with exactly the single word pong and nothing else.',
        channel: 'D1',
        channel_type: 'im',
        ts: `${dmCount}.0001`,
      },
    },
  })
  const ms = await until(`${what} reply`, 240_000, () =>
    slack.posts.slice(before).some((p) => /pong/i.test(p.text)),
  )
  const reply = slack.posts.slice(before).find((p) => /pong/i.test(p.text))
  note(
    `${what}: one turn answered in ${(ms / 1000).toFixed(1)}s, reply ${JSON.stringify(reply?.text.slice(0, 60))}`,
  )
}

// --from で移行前の commit を入れるときは、CLI の入口が apps/host/src/cli.ts にある。
const cloneCli = () =>
  existsSync(join(clone, 'apps/cli/src/main.ts'))
    ? join(clone, 'apps/cli/src/main.ts')
    : join(clone, 'apps/host/src/cli.ts')
const slackEnv = () => ({ KURUMI_SLACK_API_BASE: slack.apiBase })
const updateFrom = (root: string) =>
  run([bun, cloneCli(), 'update'], {
    cwd: clone,
    env: { KURUMI_USER_HOME: root, ...slackEnv() },
    expect: 'any',
  })

const modelConnection = `${tag}-model`
const slackApp = `${tag}-slack`

const main = async () => {
  log(`run ${tag}, temp root ${base}`)
  log(`fake Slack at ${slack.apiBase}`)
  const docker = await run(['docker', 'info', '--format', '{{.ServerVersion}}'], { expect: 'any' })
  if (docker.code !== 0) throw new Error('docker is not running')
  const secret = await run(['kurumi-op', 'read', modelTokenRef])
  const modelToken = secret.stdout.trim()
  secrets.push(modelToken)
  expectThat(modelToken.startsWith('sk-ant-oat'), 'a Claude Code token')

  await step(0, 'setup: a bare origin with HEAD as main, and a clone of it', async (note) => {
    await run(['git', 'init', '--bare', '-b', 'main', bare])
    await git(repo, 'push', '--no-verify', bare, `${from ?? 'HEAD'}:refs/heads/main`)
    await run(['git', 'clone', bare, clone])
    const head = (await git(repo, 'rev-parse', from ?? 'HEAD')).stdout.trim()
    const installed = await run([bun, 'install', '--frozen-lockfile'], { cwd: clone })
    note(
      `HEAD ${head.slice(0, 8)} pushed to the bare repo; bun install in the clone took ${(installed.ms / 1000).toFixed(1)}s`,
    )
  })

  let step1 = false
  if (wants(1) || wants(2) || wants(3) || wants(4))
    step1 = await step(1, 'first install, credentials, launch agent, one turn', async (note) => {
      const first = await updateFrom(root1)
      expectThat(first.code === 0, `update to succeed (exit ${first.code}): ${tail(first.stderr)}`)
      note(`update (first install) took ${(first.ms / 1000).toFixed(1)}s`)
      const sha = current(root1)
      const release = join(releasesOf(root1), sha)
      expectThat(/^[0-9a-f]{40}$/.test(sha), 'current to name a commit')
      expectThat(existsSync(join(release, 'bun')), 'the release to hold its own bun')
      expectThat(existsSync(wrapperOf(root1)), 'the wrapper to be written')
      expectThat((statSync(release).mode & 0o222) === 0, 'the release to be read-only')
      const record = readJson(join(homeOf(root1), 'home.json'))
      expectThat(record.owner.kind === 'release', 'the production home to be owned by a release')
      expectThat(existsSync(join(homeOf(root1), 'images', sha)), 'an image record')
      note(
        `release ${sha.slice(0, 8)}, home ${record.id}, image ${readFileSync(
          join(homeOf(root1), 'images', sha),
          'utf8',
        )
          .trim()
          .slice(0, 19)}`,
      )

      const cli = (args: string[], stdin?: string) =>
        run([wrapperOf(root1), ...args], {
          env: slackEnv(),
          ...(stdin !== undefined && { stdin }),
        })
      await cli(
        ['connection', 'add', modelConnection, '--from', 'anthropic', '--yes'],
        `${modelToken}\n`,
      )
      await cli(
        ['connection', 'add', slackApp, '--from', 'slack-app', '--yes'],
        'xapp-check\nxoxb-check\n',
      )
      await cli([
        'agent',
        'set',
        '--model',
        'haiku',
        '--git-name',
        'Kurumi',
        '--git-email',
        '29683674+ashigirl96@users.noreply.github.com',
        '--slack-app',
        slackApp,
      ])
      await cli(['assignment', 'add', modelConnection, '--cli', '--allow'])
      await cli(['set', '--slack-user', 'U1'])
      await cli(['launch-agent', 'install'])
      const ms = await until(
        'the host to connect',
        60_000,
        () => existsSync(hostLogOf(root1)) && connectedCount(root1) > 0,
      )
      note(`launch-agent install to "connected" took ${(ms / 1000).toFixed(1)}s`)
      expectThat(slack.openConnections() === 1, 'one open Slack connection')
      await askAndWait(note, 'first release')
      const shown = await cli(['show'])
      expectThat(shown.stdout.startsWith('host: running'), 'show to say the host is running')
    })
  else log('step 1 skipped')

  if (step1 && from !== undefined && wants(2))
    await step(
      2,
      'update from the old release to HEAD through its installed wrapper',
      async (note) => {
        const before = {
          sha: current(root1),
          pid: await loadedPid(root1),
          connected: connectedCount(root1),
        }
        await git(repo, 'push', '--no-verify', '--force', bare, 'HEAD:refs/heads/main')
        await git(clone, 'pull', '-q', '--ff-only', 'origin', 'main')
        await run([bun, 'install', '--frozen-lockfile'], { cwd: clone })
        const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim()
        const r = await run([wrapperOf(root1), 'update'], {
          cwd: clone,
          env: slackEnv(),
          expect: 'any',
        })
        expectThat(r.code === 0, `update to succeed (exit ${r.code}): ${tail(r.stderr)}`)
        note(`update through the old wrapper took ${(r.ms / 1000).toFixed(1)}s`)
        const sha = current(root1)
        expectThat(sha === head, `current to be HEAD ${head.slice(0, 8)}, got ${sha.slice(0, 8)}`)
        expectThat(sha !== before.sha, 'current to move')
        expectThat(
          existsSync(join(releasesOf(root1), sha, 'apps/cli/src/main.ts')),
          'the new release to hold apps/cli',
        )
        const pid = await loadedPid(root1)
        expectThat(pid !== undefined && pid !== before.pid, 'the host to be a new process')
        expectThat(connectedCount(root1) === before.connected + 1, 'a new connected line')
        expectThat(
          readFileSync(join(homeOf(root1), 'host.lock'), 'utf8').trim() === sha,
          'the host to show the new release',
        )
        const completed = await run([wrapperOf(root1), '__complete', 'conn'])
        expectThat(completed.stdout.includes('connection'), 'completion through the wrapper')
        note(`completion: ${completed.stdout.trim().split('\n').join(' ')}`)
        await until('the Slack connection', 15_000, () => slack.openConnections() === 1)
        await askAndWait(note, 'after the update from the old release')
        const shown = await run([wrapperOf(root1), 'show'])
        expectThat(shown.stdout.startsWith('host: running'), 'show to say the host is running')
      },
    )

  if (step1 && wants(3))
    await step(3, 'update with a running host, then one more turn', async (note) => {
      const before = {
        sha: current(root1),
        pid: await loadedPid(root1),
        connected: connectedCount(root1),
        backups: readdirSync(join(homeOf(root1), 'backups')).length,
      }
      await run(
        ['sh', '-c', 'date > release-check-marker.txt && git add release-check-marker.txt'],
        { cwd: clone },
      )
      await git(clone, 'commit', '-q', '-m', 'check: a harmless second release')
      await git(clone, 'push', '-q', 'origin', 'HEAD:main')
      const r = await updateFrom(root1)
      expectThat(r.code === 0, `update to succeed (exit ${r.code}): ${tail(r.stderr)}`)
      note(`update (a host running, no turns) took ${(r.ms / 1000).toFixed(1)}s`)
      note(`output: ${r.stdout.trim().split('\n').join(' | ')}`)
      const sha = current(root1)
      expectThat(sha !== before.sha, 'current to move to the new release')
      expectThat(existsSync(join(releasesOf(root1), before.sha)), 'the previous release to be kept')
      const pid = await loadedPid(root1)
      expectThat(pid !== undefined && pid !== before.pid, 'the host to be a new process')
      expectThat(connectedCount(root1) === before.connected + 1, 'a new connected line')
      expectThat(
        readFileSync(join(homeOf(root1), 'host.lock'), 'utf8').trim() === sha,
        'the host to show the new release',
      )
      expectThat(
        readdirSync(join(homeOf(root1), 'backups')).length === before.backups + 1,
        'one new backup',
      )
      await until('the Slack connection', 15_000, () => slack.openConnections() === 1)
      await askAndWait(note, 'second release')
      const shown = await run([wrapperOf(root1), 'show'])
      expectThat(shown.stdout.startsWith('host: running'), 'show to say the host is running')
    })

  if (step1 && wants(4))
    await step(4, 'a release whose host entry throws is refused', async (note) => {
      const before = {
        sha: current(root1),
        pid: await loadedPid(root1),
        connected: connectedCount(root1),
        migrations: migrationRows(join(homeOf(root1), 'kurumi.db')),
        shown: (await run([wrapperOf(root1), 'show'])).stdout,
        backups: readdirSync(join(homeOf(root1), 'backups')).join(),
      }
      const entry = join(clone, 'apps/host/src/main.ts')
      writeFileSync(
        entry,
        `throw new Error('release-check: broken release')\n${readFileSync(entry, 'utf8')}`,
      )
      await git(clone, 'commit', '-q', '-am', 'check: a broken release')
      await git(clone, 'push', '-q', 'origin', 'HEAD:main')
      const r = await updateFrom(root1)
      note(`update exited ${r.code} after ${(r.ms / 1000).toFixed(1)}s: ${r.stderr.split('\n')[0]}`)
      expectThat(r.code !== 0, 'update to fail')
      expectThat(r.stderr.includes('does not start'), 'the failure to come from the verification')
      expectThat(current(root1) === before.sha, 'current to be unchanged')
      expectThat((await loadedPid(root1)) === before.pid, 'the same host process')
      expectThat(connectedCount(root1) === before.connected, 'no new connection')
      expectThat(
        migrationRows(join(homeOf(root1), 'kurumi.db')) === before.migrations,
        'the DB migrations to be unchanged',
      )
      expectThat(
        (await run([wrapperOf(root1), 'show'])).stdout === before.shown,
        'show to be unchanged',
      )
      expectThat(
        readdirSync(join(homeOf(root1), 'backups')).join() === before.backups,
        'no new backup',
      )
      await run([wrapperOf(root1), 'show'])
    })
}

let failed = false
try {
  await main()
} catch (e) {
  failed = true
  log(`ABORTED: ${e instanceof Error ? e.message : String(e)}`)
} finally {
  await cleanup()
}

log('===== summary')
for (const r of results) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.seconds.toFixed(1)}s`)
process.exit(failed || results.some((r) => !r.ok) ? 1 : 0)
