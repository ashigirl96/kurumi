import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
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

// 本物の git・bun・tar・launchd・Docker で `kurumi update` と `__install` を流す。
// 手順は README.md。`bun apps/host/src/real/release-check.ts [--only 1|2|3|4]` で流す。
// 本物の ~/.kurumi・~/.local/*・~/Library/LaunchAgents には触らない。

const repo = resolve(import.meta.dir, '../../../..')
const interimCommit = 'd3bfe9c'
const tag = `kcheck-${randomBytes(3).toString('hex')}`
const instance = tag
const adoptInstance = `${tag}-adopt`
const uid = process.getuid!()
const gitIdentity = ['-c', 'user.name=Kurumi', '-c', 'user.email=kurumi-check@example.invalid']
const modelTokenRef = 'op://AgentSecrets/36hp6m5x7tulor3rbvbxaobkve/claude-code-token'
const bun = process.execPath

const onlyIndex = process.argv.indexOf('--only')
const only = onlyIndex === -1 ? undefined : Number(process.argv[onlyIndex + 1])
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
const root2 = join(base, 'root2')
const interimDir = join(base, 'interim')
const adoptHome = join(base, 'adopt-home')
const homeOf = (root: string) => join(root, '.kurumi')
const wrapperOf = (root: string) => join(root, '.local/bin/kurumi')
const currentOf = (root: string) => join(root, '.local/share/kurumi/current')
const releasesOf = (root: string) => join(root, '.local/share/kurumi/releases')
const hostLogOf = (root: string, name: string) =>
  join(homeOf(root), 'instances', name, 'logs/host.log')
const labelOf = (name: string) => `dev.kurumi.host.${name}`
const oldNetwork = `${tag}-oldnet`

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
const loadedPid = async (name: string) => {
  const r = await run(['launchctl', 'print', `gui/${uid}/${labelOf(name)}`], { expect: 'any' })
  return r.code === 0 ? (/\bpid = (\d+)/.exec(r.stdout)?.[1] ?? 'loaded-no-pid') : undefined
}
const connectedCount = (root: string, name: string) =>
  (readFileSync(hostLogOf(root, name), 'utf8').match(/"event":"connected"/g) ?? []).length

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

const homeIds: { path: string; id: string; names: string[] }[] = []
const collectHomes = () => {
  homeIds.length = 0
  for (const path of [homeOf(root1), homeOf(root2), adoptHome]) {
    const record = join(path, 'home.json')
    const instancesDir = join(path, 'instances')
    const names = existsSync(instancesDir) ? readdirSync(instancesDir) : []
    homeIds.push({ path, id: existsSync(record) ? readJson(record).id : '', names })
  }
}

const findLedgers = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = join(dir, e.name)
        if (
          e.isDirectory() &&
          !['node_modules', '.git', 'releases', 'clone', 'interim'].includes(e.name)
        )
          return findLedgers(p)
        return e.name === 'credentials.json' ? [p] : []
      })
    : []

let cleaned = false
const cleanup = async () => {
  if (cleaned) return
  cleaned = true
  log('===== cleanup')
  const removed: string[] = []
  collectHomes()
  const names = [instance, adoptInstance]
  for (const name of names) {
    const label = labelOf(name)
    if (!label.includes(tag)) throw new Error(`refusing to touch ${label}`)
    const r = await run(['launchctl', 'bootout', `gui/${uid}/${label}`], { expect: 'any' })
    if (r.code === 0) removed.push(`launchd ${label}`)
  }
  for (const { id, names: homeNames } of homeIds) {
    if (id === '') continue
    for (const name of homeNames) {
      if (!name.includes(tag)) continue
      const relay = `kurumi-relay-${id}-${name}`
      if ((await run(['docker', 'rm', '-f', relay], { expect: 'any' })).stdout.trim() !== '')
        removed.push(`docker relay ${relay}`)
      for (const label of [`kurumi.agent=${id}.${name}`, `kurumi.relay=${id}.${name}`]) {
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
  }
  for (const leftover of [`kurumi-relay-${adoptInstance}`, `kurumi-relay-${instance}`])
    if ((await run(['docker', 'rm', '-f', leftover], { expect: 'any' })).stdout.trim() !== '')
      removed.push(`docker container ${leftover}`)
  if ((await run(['docker', 'network', 'rm', oldNetwork], { expect: 'any' })).code === 0)
    removed.push(`docker network ${oldNetwork}`)
  const ledgers = findLedgers(base)
  const ids = new Set<string>()
  for (const file of ledgers)
    try {
      for (const r of readJson(file).credentials ?? []) ids.add(String(r.id))
    } catch {}
  for (const root of [root1, root2]) {
    if (!existsSync(wrapperOf(root))) continue
    const listed = await run([wrapperOf(root), 'credential', 'list'], {
      expect: 'any',
      env: { KURUMI_SLACK_API_BASE: slack.apiBase },
    })
    for (const line of listed.stdout.split('\n').filter(Boolean)) {
      const name = line.split('\t')[0] ?? ''
      const r = await run([wrapperOf(root), 'credential', 'remove', name], {
        expect: 'any',
        env: { KURUMI_SLACK_API_BASE: slack.apiBase },
      })
      if (r.code === 0) removed.push(`credential ${name} (cli)`)
    }
  }
  for (const id of ids) {
    if (await Bun.secrets.delete({ service: 'kurumi', name: id })) removed.push(`keychain ${id}`)
    if ((await Bun.secrets.get({ service: 'kurumi', name: id })) !== null)
      log(`  WARNING: keychain item ${id} is still there`)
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

const keychainReadWithReleaseBun = async (root: string, id: string) => {
  const script = `console.log((await Bun.secrets.get({ service: 'kurumi', name: process.argv[1] }))?.length ?? 'null')`
  const r = await run([join(currentOf(root), 'bun'), '--no-env-file', '-e', script, id], {
    expect: 'any',
  })
  expectThat(
    r.code === 0 && /^\d+$/.test(r.stdout.trim()),
    `the release's bun to read the keychain item (got ${r.stdout.trim()})`,
  )
  return r.ms
}

const cloneCli = join(clone, 'apps/host/src/cli.ts')
const slackEnv = () => ({ KURUMI_SLACK_API_BASE: slack.apiBase })
const updateFrom = (root: string, extra: string[] = []) =>
  run([bun, cloneCli, 'update', ...extra], {
    cwd: clone,
    env: { KURUMI_USER_HOME: root, ...slackEnv() },
    expect: 'any',
  })

const modelCredential = `${tag}-model`
const githubCredential = `${tag}-github`
const slackCredential = `${tag}-slack`
let modelCredentialId = ''

const main = async () => {
  log(`run ${tag}, temp root ${base}`)
  log(`fake Slack at ${slack.apiBase}`)
  const docker = await run(['docker', 'info', '--format', '{{.ServerVersion}}'], { expect: 'any' })
  if (docker.code !== 0) throw new Error('docker is not running')
  const secret = await run(['agent-op', 'read', modelTokenRef])
  const modelToken = secret.stdout.trim()
  secrets.push(modelToken)
  expectThat(modelToken.startsWith('sk-ant-oat'), 'a Claude Code token')

  await step(0, 'setup: a bare origin with HEAD as main, and a clone of it', async (note) => {
    await run(['git', 'init', '--bare', '-b', 'main', bare])
    await git(repo, 'push', '--no-verify', bare, 'HEAD:refs/heads/main')
    await run(['git', 'clone', bare, clone])
    const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim()
    const installed = await run([bun, 'install', '--frozen-lockfile'], { cwd: clone })
    note(
      `HEAD ${head.slice(0, 8)} pushed to the bare repo; bun install in the clone took ${(installed.ms / 1000).toFixed(1)}s`,
    )
  })

  let step1 = false
  if (wants(1) || wants(3) || wants(4))
    step1 = await step(
      1,
      'first install, credentials, instance, launch agent, one turn',
      async (note) => {
        const first = await updateFrom(root1)
        expectThat(
          first.code === 0,
          `update to succeed (exit ${first.code}): ${tail(first.stderr)}`,
        )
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
        await cli(['credential', 'add', modelCredential, '--kind', 'model'], `${modelToken}\n`)
        await cli(['credential', 'add', githubCredential, '--kind', 'github'], 'github_pat_check\n')
        await cli(
          ['credential', 'add', slackCredential, '--kind', 'slack'],
          'xapp-check\nxoxb-check\n',
        )
        await cli(['instance', 'create', instance])
        await cli([
          'agent',
          'set',
          instance,
          '--model',
          'haiku',
          '--git-name',
          'Kurumi',
          '--git-email',
          '29683674+ashigirl96@users.noreply.github.com',
          '--model-credential',
          modelCredential,
          '--github-credential',
          githubCredential,
        ])
        await cli(['slack', 'connect', instance, '--app', slackCredential, '--user', 'U1'])
        modelCredentialId = readJson(join(homeOf(root1), 'credentials.json')).credentials.find(
          (c: { name: string }) => c.name === modelCredential,
        ).id

        const readMs = await keychainReadWithReleaseBun(root1, modelCredentialId)
        note(`the release's copied bun read the keychain item without a prompt in ${readMs} ms`)

        await cli(['launch-agent', 'install', instance])
        const ms = await until(
          'the host to connect',
          60_000,
          () => existsSync(hostLogOf(root1, instance)) && connectedCount(root1, instance) > 0,
        )
        note(`launch-agent install to "connected" took ${(ms / 1000).toFixed(1)}s`)
        expectThat(slack.openConnections() === 1, 'one open Slack connection')
        await askAndWait(note, 'first release')
        const listed = await cli(['instance', 'list'])
        expectThat(
          listed.stdout.includes(`${instance}\trunning`),
          'instance list to show it running',
        )
      },
    )
  else log('step 1 skipped')

  if (wants(2))
    await step(2, 'adopt an interim-shaped home (#46), twice', async (note) => {
      const archive = join(base, 'interim.tar')
      mkdirSync(interimDir, { recursive: true })
      await run(['git', '-C', repo, 'archive', '--format=tar', '-o', archive, interimCommit])
      await run(['tar', '-x', '-f', archive, '-C', interimDir])
      await run([bun, 'install', '--frozen-lockfile'], { cwd: interimDir })
      const interim = (args: string[], stdin?: string) =>
        run([bun, join(interimDir, 'apps/host/src/cli.ts'), ...args], {
          env: { KURUMI_HOME: adoptHome },
          ...(stdin !== undefined && { stdin }),
        })
      await interim(['instance', 'create', adoptInstance])
      await interim(
        ['credential', 'add', `${tag}-adopt-github`, '--kind', 'github'],
        'github_pat_check\n',
      )
      const ledger = readJson(join(adoptHome, 'credentials.json'))
      expectThat(ledger.version === undefined, 'the interim ledger to have no version')
      expectThat(
        !existsSync(join(adoptHome, 'home.json')),
        'the interim home to have no owner record',
      )
      const oldLabel = `kurumi.agent=${adoptInstance}`
      await run(['docker', 'network', 'create', '--label', oldLabel, oldNetwork])
      const anyImage = (
        await run(['docker', 'images', '-q', 'kurumi-agent'], { expect: 'any' })
      ).stdout
        .split('\n')
        .find(Boolean)
      if (anyImage)
        await run([
          'docker',
          'create',
          '--name',
          `kurumi-relay-${adoptInstance}`,
          '--label',
          `kurumi.relay=${adoptInstance}`,
          anyImage,
        ])
      mkdirSync(root2, { recursive: true })
      await run(['cp', '-R', adoptHome, homeOf(root2)])
      note(`interim home built from ${interimCommit}: ${readdirSync(homeOf(root2)).join(', ')}`)

      const snapshot = () => ({
        record: readFileSync(join(homeOf(root2), 'home.json'), 'utf8'),
        ledger: readFileSync(join(homeOf(root2), 'credentials.json'), 'utf8'),
        image: readFileSync(join(homeOf(root2), 'images', current(root2)), 'utf8'),
        migrations: migrationRows(join(homeOf(root2), 'instances', adoptInstance, 'kurumi.db')),
        current: current(root2),
      })
      const states = new Map<number, ReturnType<typeof snapshot>>()
      for (const n of [1, 2]) {
        const r = await updateFrom(root2, ['--adopt'])
        expectThat(r.code === 0, `adopt run ${n} to succeed (exit ${r.code}): ${tail(r.stderr)}`)
        note(`adopt run ${n} took ${(r.ms / 1000).toFixed(1)}s`)
        states.set(n, snapshot())
        if (n === 1) {
          const net = await run(['docker', 'network', 'ls', '-q', '--filter', `name=${oldNetwork}`])
          const box = await run([
            'docker',
            'ps',
            '-aq',
            '--filter',
            `name=kurumi-relay-${adoptInstance}`,
          ])
          expectThat(
            net.stdout.trim() === '' && box.stdout.trim() === '',
            'the old-label Docker resources to be removed',
          )
          note(
            `old-label Docker resources (network${anyImage ? ' and relay container' : ''}) were removed`,
          )
        }
        const cli = (args: string[]) => run([wrapperOf(root2), ...args], { env: slackEnv() })
        const shown = await cli(['instance', 'show', adoptInstance])
        expectThat(shown.stdout.includes('agent kurumi'), 'instance show to pass the DB check')
        await cli(['credential', 'list'])
      }
      const a = states.get(1)
      const b = states.get(2)
      if (!a || !b) throw new Error('missing an adopt snapshot')
      expectThat(
        readJson(join(homeOf(root2), 'home.json')).owner.kind === 'release',
        'a release owner',
      )
      expectThat(
        readJson(join(homeOf(root2), 'credentials.json')).version === 1,
        'a versioned ledger',
      )
      expectThat(a.image.trim().startsWith('sha256:'), 'an image record with an ID')
      expectThat(
        JSON.stringify(a) === JSON.stringify(b),
        'the second adopt to leave the same state',
      )
      const backups = readdirSync(join(homeOf(root2), 'backups')).length
      note(
        `state identical after the second run (record id ${JSON.parse(a.record).id}); ${backups} backups taken`,
      )
    })

  if (step1 && wants(3))
    await step(3, 'update with a running host, then one more turn', async (note) => {
      const before = {
        sha: current(root1),
        pid: await loadedPid(instance),
        connected: connectedCount(root1, instance),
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
      const pid = await loadedPid(instance)
      expectThat(pid !== undefined && pid !== before.pid, 'the host to be a new process')
      expectThat(connectedCount(root1, instance) === before.connected + 1, 'a new connected line')
      expectThat(
        readFileSync(join(homeOf(root1), 'instances', instance, 'host.lock'), 'utf8').trim() ===
          sha,
        'the host to show the new release',
      )
      expectThat(
        readdirSync(join(homeOf(root1), 'backups')).length === before.backups + 1,
        'one new backup',
      )
      const readMs = await keychainReadWithReleaseBun(root1, modelCredentialId)
      note(
        `the new release's copied bun read the old bun's keychain item without a prompt in ${readMs} ms`,
      )
      await until('the Slack connection', 15_000, () => slack.openConnections() === 1)
      await askAndWait(note, 'second release')
      const listed = await run([wrapperOf(root1), 'instance', 'list'])
      expectThat(listed.stdout.includes(`${instance}\trunning`), 'instance list to show it running')
    })

  if (step1 && wants(4))
    await step(4, 'a release whose host entry throws is refused', async (note) => {
      const before = {
        sha: current(root1),
        pid: await loadedPid(instance),
        connected: connectedCount(root1, instance),
        migrations: migrationRows(join(homeOf(root1), 'instances', instance, 'kurumi.db')),
        shown: (await run([wrapperOf(root1), 'instance', 'show', instance])).stdout,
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
      expectThat((await loadedPid(instance)) === before.pid, 'the same host process')
      expectThat(connectedCount(root1, instance) === before.connected, 'no new connection')
      expectThat(
        migrationRows(join(homeOf(root1), 'instances', instance, 'kurumi.db')) ===
          before.migrations,
        'the DB migrations to be unchanged',
      )
      expectThat(
        (await run([wrapperOf(root1), 'instance', 'show', instance])).stdout === before.shown,
        'instance show to be unchanged',
      )
      expectThat(
        readdirSync(join(homeOf(root1), 'backups')).join() === before.backups,
        'no new backup',
      )
      await run([wrapperOf(root1), 'instance', 'list'])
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
