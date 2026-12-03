import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { connectorContainerDir } from '@kurumi/agent-runtime/connector-sandbox'
import { agentContainerDir } from '@kurumi/agent-runtime/sandbox'
import { transitionTurn } from '@kurumi/agent-runtime/store'
import { Effect } from 'effect'

import { breakSchema, harness, moveIntoInstance, tokens } from './cli-harness.ts'
import type { Responder } from './cli-harness.ts'
import { dbLayer } from './db.ts'
import { migrateHome } from './home-db.ts'
import { hostLabel } from './launch-agent.ts'
import { legacyLabel } from './legacy-instance.ts'
import { lockSupported, release, tryLock } from './lock.ts'
import { dbPath, hostLockPath } from './paths.ts'
import { newTurn } from './test-support.ts'

const commit = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const uid = process.getuid!()

type Behavior = {
  verifyCode: number
  imageFails: boolean
  connects: (label: string) => boolean
  stubborn: boolean
  docker: Responder | undefined
}

let h: ReturnType<typeof harness>
let behavior: Behavior
const loaded = new Set<string>()
const holders = new Map<string, number>()
const label = () => hostLabel(JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).id)
const hostLog = () => join(h.home, 'logs/host.log')
const legacyPlist = () => join(h.places.launchAgents, `${legacyLabel('prod')}.plist`)

const reset = () => {
  Bun.spawnSync(['chmod', '-R', 'u+w', h.dir])
  for (const fd of holders.values()) release(fd)
  holders.clear()
  loaded.clear()
  h.cleanup()
}
afterEach(reset)

const labelOf = (path: string) => (path.split('/').at(-1) ?? '').replace(/\.plist$/, '')

const launchd: Responder = ({ cmd }) => {
  const [program, sub = '', target = ''] = cmd
  if (cmd.some((c) => c.endsWith('apps/host/src/main.ts')))
    return { code: behavior.verifyCode, stderr: behavior.verifyCode === 11 ? '' : 'boom' }
  if (program === 'launchctl') {
    const name = labelOf(target)
    if (sub === 'print') return { code: loaded.has(name) ? 0 : 113 }
    if (sub === 'bootout') {
      loaded.delete(name)
      const fd = holders.get(name)
      if (fd !== undefined && !behavior.stubborn) {
        release(fd)
        holders.delete(name)
      }
      return { code: 0 }
    }
    if (sub === 'bootstrap') {
      if (!existsSync(cmd[3] ?? ''))
        return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' }
      const started = labelOf(cmd[3] ?? '')
      loaded.add(started)
      if (started === label() && behavior.connects(started)) {
        mkdirSync(join(hostLog(), '..'), { recursive: true })
        writeFileSync(hostLog(), '{"event":"connected"}\n', { flag: 'a' })
      }
      return { code: 0 }
    }
  }
  const custom = program === 'docker' ? behavior.docker?.({ cmd }) : undefined
  if (custom) return custom
  if (program === 'docker' && sub === 'image' && target === 'inspect')
    return behavior.imageFails ? { code: 1 } : { stdout: 'sha256:abc123\n' }
  if (program === 'docker' && sub === 'build') return { code: behavior.imageFails ? 1 : 0 }
  return undefined
}

const newRoot = () => join(h.places.releases, commit)

const setup = async (mode: 'current' | 'legacy' | 'none' = 'current') => {
  behavior = {
    verifyCode: 11,
    imageFails: false,
    connects: () => true,
    stubborn: false,
    docker: undefined,
  }
  h = harness('release', launchd)
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  if (mode !== 'none') {
    await migrateHome(h.home)
    mkdirSync(h.places.launchAgents, { recursive: true })
  }
  if (mode === 'current') {
    loaded.add(label())
    writeFileSync(join(h.places.launchAgents, `${label()}.plist`), 'old host')
  }
  if (mode === 'legacy') {
    await h.run(['set', '--slack-user', 'U9'])
    moveIntoInstance(h.home, 'prod')
    loaded.add(legacyLabel('prod'))
    writeFileSync(legacyPlist(), 'old prod')
  }
  const container = join(newRoot(), 'packages/agent-runtime/container')
  mkdirSync(container, { recursive: true })
  copyFileSync(join(agentContainerDir, 'Dockerfile'), join(container, 'Dockerfile'))
  const connectors = join(newRoot(), 'packages/agent-runtime/connector-container')
  mkdirSync(connectors, { recursive: true })
  for (const name of readdirSync(connectorContainerDir).filter((n) => n !== 'node_modules'))
    copyFileSync(join(connectorContainerDir, name), join(connectors, name))
  mkdirSync(join(h.places.releases, previous), { recursive: true })
  mkdirSync(join(h.places.current, '..'), { recursive: true })
  Bun.spawnSync(['ln', '-s', join(h.places.releases, previous), h.places.current])
  h.calls.length = 0
}

const install = (...flags: string[]) =>
  h.run(['__install', commit, ...flags], [], {
    origin: { kind: 'release', root: newRoot(), commit },
  })

const plist = () => readFileSync(join(h.places.launchAgents, `${label()}.plist`), 'utf8')
const current = () => (existsSync(h.places.current) ? readlinkSync(h.places.current) : undefined)
const backups = () => readdirSync(join(h.home, 'backups'))
const tag = (cmd: readonly string[]) =>
  cmd[0] === 'launchctl' ? `${cmd[0]} ${cmd[1]}` : (cmd[0] ?? '').replace(/^.*\/bun$/, 'bun')
const tags = () => h.calls.map((c) => tag(c.cmd))
const endState = () => ({
  current: current(),
  plist: plist(),
  image: readFileSync(join(h.home, 'images', commit), 'utf8'),
  loaded: [...loaded].toSorted(),
})
const normalized = (state: ReturnType<typeof endState>) =>
  JSON.parse(
    JSON.stringify(state)
      .replaceAll(h.dir, '<dir>')
      .replaceAll(/dev\.kurumi\.host\.[0-9a-f]{12}/g, '<label>'),
  )
const migrationState = async () => {
  const r = await h.run(['show'])
  return r.code === 0 ? 'ok' : r.err
}

const startTurn = () =>
  Effect.runPromise(
    newTurn('m1').pipe(
      Effect.tap((id) => transitionTurn(id, 'queued', 'running')),
      Effect.provide(dbLayer(dbPath(h.home), 'check')),
    ),
  )

const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const
const listeners = () => signals.map((s) => process.listenerCount(s))

const endTurns = () => {
  const db = new Database(dbPath(h.home))
  db.run("UPDATE turns SET state = 'completed'")
  db.close()
}

describe.skipIf(!lockSupported)('__install', () => {
  test('happy path: runs the steps in order and leaves the new release running', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    const r = await install()
    expect(r.code).toBe(0)

    expect(tags()).toEqual([
      'bun',
      'launchctl print',
      'launchctl bootout',
      'docker',
      'docker',
      'plutil',
      'launchctl bootstrap',
    ])
    expect(h.calls[0]!.cmd).toEqual([
      join(newRoot(), 'bun'),
      '--no-env-file',
      join(newRoot(), 'apps/host/src/main.ts'),
    ])
    expect(h.calls[0]!.env?.KURUMI_HOME).toBeDefined()
    expect(h.calls[2]!.cmd[2]).toBe(`gui/${uid}/${label()}`)

    expect(current()).toBe(newRoot())
    expect(readFileSync(h.places.wrapper, 'utf8')).toContain('__complete')
    expect(statSync(h.places.wrapper).mode & 0o111).not.toBe(0)
    expect(readFileSync(join(h.home, 'images', commit), 'utf8')).toBe('sha256:abc123\n')
    expect(backups()).toHaveLength(1)
    const backup = join(h.home, 'backups', backups()[0]!)
    expect(backup).toMatch(new RegExp(`Z-${previous}-to-${commit}$`))
    expect(existsSync(join(backup, 'kurumi.db'))).toBe(true)
    expect(existsSync(join(backup, 'connections.db'))).toBe(true)
    expect(readdirSync(backup, { recursive: true }).some((f) => String(f).endsWith('.key'))).toBe(
      false,
    )
    expect(await migrationState()).toBe('ok')
    expect(plist()).toContain(`${h.places.current}/bun`)
    expect(loaded.has(label())).toBe(true)
    expect(r.out).toContain('migrated')
    expect(r.out).toContain('connected')
  })

  test('the update turns the instructions of an earlier release into the agent CLAUDE.md and keeps them for a rollback', async () => {
    await setup()
    const agent = join(h.home, 'agents/kurumi')
    rmSync(join(agent, 'config'), { recursive: true })
    writeFileSync(join(agent, 'instructions.md'), 'be nice')
    expect((await install()).code).toBe(0)
    expect(readFileSync(join(agent, 'config/CLAUDE.md'), 'utf8')).toBe('be nice')
    expect(readFileSync(join(agent, 'instructions.md'), 'utf8')).toBe('be nice')
  })

  test('the same commit twice ends in the same state', async () => {
    await setup()
    await install()
    const first = endState()
    expect((await install()).code).toBe(0)
    expect(endState()).toEqual(first)
    expect(backups()).toHaveLength(2)
  })

  test('a rerun after a run that died with the host booted out rewrites the plist and restarts it', async () => {
    await setup()
    loaded.clear()
    const r = await install()
    expect(r.code).toBe(0)
    expect(plist()).toContain(`${h.places.current}/bun`)
    expect(loaded.has(label())).toBe(true)
    expect(r.out).toContain('connected')
  })

  test('a run that fails, then dies after bootout, then runs again ends like a clean run', async () => {
    await setup()
    expect((await install()).code).toBe(0)
    const clean = normalized(endState())
    reset()

    await setup()
    behavior.connects = () => false
    expect((await install()).code).toBe(1)
    loaded.clear()
    behavior.connects = () => true
    expect((await install()).code).toBe(0)
    expect(normalized(endState())).toEqual(clean)
  })

  test('signals after the hosts were stopped are reported and do not stop it', async () => {
    await setup()
    const before = listeners()
    behavior.docker = ({ cmd }) => {
      if (cmd[1] === 'image') for (const s of signals) process.emit(s)
      return undefined
    }
    const r = await install()
    expect(r.code).toBe(0)
    expect(r.err).toContain('the update will finish or roll back')
    expect(listeners()).toEqual(before)
  })

  test('signals during the turn wait are not held, so Ctrl-C still ends the run before anything changes', async () => {
    await setup()
    const before = listeners()
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    await startTurn()
    const during: number[][] = []
    h.clock.onSleep = () => {
      during.push(listeners())
      endTurns()
    }
    expect((await install()).code).toBe(0)
    expect(during[0]).toEqual(before)
  })

  test('a release that does not start (exit other than 11) changes nothing', async () => {
    await setup()
    behavior.verifyCode = 1
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('does not start')
    expect(tags()).toEqual(['bun'])
    expect(current()).toBe(join(h.places.releases, previous))
    expect(existsSync(join(h.home, 'backups'))).toBe(false)
    expect(loaded.size).toBe(1)
  })

  test('a CLI write holding the shared lock is refused before anything is stopped', async () => {
    await setup()
    const fd = tryLock(join(h.home, 'update.lock'), 'shared')!
    const r = await install()
    release(fd)
    expect(r.code).toBe(1)
    expect(r.err).toContain('a CLI command')
    expect(tags()).toEqual(['bun'])
    expect(loaded.size).toBe(1)
  })

  test('a foreground host (host lock held, label not loaded) is refused and named', async () => {
    await setup()
    loaded.delete(label())
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('foreground')
    expect(tags()).not.toContain('launchctl bootout')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(existsSync(join(h.home, 'backups'))).toBe(false)
  })

  test('a host that launchd runs without a plist is refused and named, before anything is stopped', async () => {
    await setup()
    rmSync(join(h.places.launchAgents, `${label()}.plist`))
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain(`launchctl bootout gui/${uid}/${label()}`)
    expect(tags()).not.toContain('launchctl bootout')
    expect(loaded.size).toBe(1)
    expect(current()).toBe(join(h.places.releases, previous))
    expect(existsSync(join(h.home, 'backups'))).toBe(false)
  })

  test('running turns are waited for; past the limit the update gives up without changes', async () => {
    await setup()
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    await startTurn()
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('--now')
    expect(h.clock.ms).toBeGreaterThanOrEqual(15 * 60_000)
    expect(tags()).not.toContain('launchctl bootout')
    expect(loaded.size).toBe(1)
    expect(current()).toBe(join(h.places.releases, previous))
  })

  test('the update goes on once the turns have ended', async () => {
    await setup()
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    await startTurn()
    let sleeps = 0
    h.clock.onSleep = () => {
      if (++sleeps === 3) endTurns()
    }
    expect((await install()).code).toBe(0)
    expect(h.clock.ms).toBe(3 * 2000)
  })

  test('--now does not wait for turns', async () => {
    await setup()
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    await startTurn()
    expect((await install('--now')).code).toBe(0)
    expect(h.clock.ms).toBeLessThan(2000)
  })

  test('a turn left running by a stopped host does not hold the update', async () => {
    await setup()
    loaded.delete(label())
    await startTurn()
    expect((await install()).code).toBe(0)
    expect(h.clock.ms).toBeLessThan(2000)
  })

  test('an image failure puts everything back: DBs, current, LaunchAgents', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    behavior.imageFails = true
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('docker build failed')
    expect(r.err).toContain('the state before the update is back')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(plist()).toBe('old host')
    expect(await migrationState()).toContain('pending')
    expect(h.calls.filter((c) => c.cmd[1] === 'bootstrap').map((c) => c.cmd[3])).toEqual([
      join(h.places.launchAgents, `${label()}.plist`),
    ])
    expect(loaded.size).toBe(1)
    expect(existsSync(join(h.home, 'images', commit))).toBe(false)
    const fd = tryLock(join(h.home, 'update.lock'))
    expect(fd).toBeDefined()
    release(fd!)
  })

  test('a failure after the DB and the store were migrated puts both back, and leaves the key file where it is', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    const [keyName] = readdirSync(h.places.keys)
    const keyBytes = readFileSync(join(h.places.keys, keyName!), 'utf8')
    rmSync(join(h.home, 'connections.db'), { force: true })
    // the wrapper cannot be written when its directory is a file
    mkdirSync(h.places.userHome + '/.local', { recursive: true })
    writeFileSync(join(h.places.userHome, '.local/bin'), 'not a directory')
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('the state before the update is back')
    expect(existsSync(join(h.home, 'connections.db'))).toBe(false)
    expect(await migrationState()).toContain('pending')
    expect(readFileSync(join(h.places.keys, keyName!), 'utf8')).toBe(keyBytes)
  })

  test('a migration failure puts everything back', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'unknown')
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('the state before the update is back')
    expect(await migrationState()).toContain('does not match this code')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(loaded.size).toBe(1)
    expect(h.calls.filter((c) => c.cmd[1] === 'bootstrap')).toHaveLength(1)
  })

  test('a host that keeps its lock after bootout is rolled back', async () => {
    await setup()
    behavior.stubborn = true
    holders.set(label(), tryLock(hostLockPath(h.home))!)
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('kept its lock')
    expect(h.clock.ms).toBeGreaterThanOrEqual(30_000)
    expect(current()).toBe(join(h.places.releases, previous))
    expect(loaded.size).toBe(1)
  })

  test('a host that does not connect is booted out and reported; DB and current stay new', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    behavior.connects = () => false
    const r = await install()
    expect(r.code).toBe(1)
    expect(loaded.has(label())).toBe(false)
    expect(r.err).toContain(hostLog())
    expect(r.err).toContain(join(h.places.releases, previous))
    expect(r.err).toContain(join(h.home, 'backups', backups()[0]!))
    expect(r.err).toContain('are lost')
    expect(current()).toBe(newRoot())
    expect(await migrationState()).toBe('ok')
    expect(h.calls.at(-1)!.cmd.slice(0, 2)).toEqual(['launchctl', 'bootout'])
  })

  test('after a rerun, the hand-restore text names the backup taken before the migrations', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    behavior.connects = () => false
    expect((await install()).code).toBe(1)
    const [beforeMigration] = backups()
    h.clock.ms += 1000
    const r = await install()
    expect(r.code).toBe(1)
    const rerun = backups().find((b) => b !== beforeMigration)!
    expect(r.err).toContain(`backup: ${join(h.home, 'backups', beforeMigration!)}`)
    expect(r.err).not.toContain(rerun)
    expect(r.err).toContain(`previous release: ${join(h.places.releases, previous)}`)
  })

  test('the run that switches current names its own backup, not one from an earlier rolled-back run', async () => {
    await setup()
    behavior.imageFails = true
    expect((await install()).code).toBe(1)
    const [rolledBack] = backups()
    h.clock.ms += 1000
    behavior.imageFails = false
    behavior.connects = () => false
    const r = await install()
    expect(r.code).toBe(1)
    const own = backups().find((b) => b !== rolledBack)!
    expect(r.err).toContain(`backup: ${join(h.home, 'backups', own)}`)
    expect(r.err).not.toContain(rolledBack!)
  })

  test('only the old connection line does not count: the log is read after its earlier size', async () => {
    await setup()
    const log = hostLog()
    mkdirSync(join(log, '..'), { recursive: true })
    writeFileSync(log, '{"event":"connected"}\n')
    behavior.connects = () => false
    expect((await install()).code).toBe(1)
  })

  test('pruning keeps current, the previous release and the newest other, 3 backups, and every image', async () => {
    await setup()
    const old = ['1', '2', '3', '4'].map((c) => c.repeat(40))
    old.forEach((name, i) => {
      const dir = join(h.places.releases, name)
      mkdirSync(join(dir, 'sub'), { recursive: true })
      writeFileSync(join(dir, 'sub/file'), 'x')
      Bun.spawnSync(['chmod', '-R', 'a-w', dir])
      utimesSync(dir, 1000 + i, 1000 + i)
    })
    mkdirSync(join(h.home, 'backups'), { recursive: true })
    for (const name of ['19600101T000000Z-x', '19600102T000000Z-x', '19600103T000000Z-x'])
      mkdirSync(join(h.home, 'backups', name))
    mkdirSync(join(h.home, 'images'), { recursive: true })
    writeFileSync(join(h.home, 'images', old[0]!), 'sha256:old')
    expect((await install()).code).toBe(0)
    expect(readdirSync(h.places.releases).toSorted()).toEqual(
      [commit, previous, old[3]!].toSorted(),
    )
    expect(backups()).toHaveLength(3)
    expect(backups().some((b) => b.endsWith(`to-${commit}`))).toBe(true)
    expect(backups()).not.toContain('19600101T000000Z-x')
    expect(readdirSync(join(h.home, 'images')).toSorted()).toEqual(
      [old[0]!, commit, `${commit}.connector`].toSorted(),
    )
  })

  test('a rerun after current was switched still names and keeps the release before it', async () => {
    await setup()
    utimesSync(join(h.places.releases, previous), 1000, 1000)
    for (const [i, name] of ['1', '2'].map((c) => c.repeat(40)).entries()) {
      mkdirSync(join(h.places.releases, name))
      utimesSync(join(h.places.releases, name), 2000 + i, 2000 + i)
    }
    behavior.connects = () => false
    expect((await install()).code).toBe(1)
    behavior.connects = () => true
    expect((await install()).code).toBe(0)
    expect(backups().toSorted().at(-1)).toMatch(new RegExp(`-${previous}-to-${commit}$`))
    expect(readdirSync(h.places.releases)).toContain(previous)
  })

  test('reruns keep every backup made for the current or the previous release', async () => {
    await setup()
    const unrelated = `19600101T000000Z-none-to-${'1'.repeat(40)}`
    const forPrevious = `19600102T000000Z-none-to-${previous}`
    mkdirSync(join(h.home, 'backups', unrelated), { recursive: true })
    mkdirSync(join(h.home, 'backups', forPrevious))
    for (let i = 0; i < 4; i++) {
      h.clock.ms += 1000
      expect((await install()).code).toBe(0)
    }
    expect(backups()).toContain(forPrevious)
    expect(backups()).not.toContain(unrelated)
    expect(backups().filter((b) => b.endsWith(`-to-${commit}`))).toHaveLength(4)
  })

  test('many reruns keep the backup taken before the migrations and the newest 3', async () => {
    await setup()
    for (let i = 0; i < 8; i++) {
      h.clock.ms += 1000
      expect((await install()).code).toBe(0)
    }
    expect(backups()).toHaveLength(4)
    expect(backups().toSorted()[0]).toMatch(/^19700101T000001Z-/)
  })

  test('KURUMI_HOME is ignored: the production home is updated and the other home is not touched', async () => {
    await setup()
    breakSchema(dbPath(h.home), 'pending')
    const other = join(h.dir, 'other-home')
    const r = await h.run(['__install', commit], [], {
      origin: { kind: 'release', root: newRoot(), commit },
      homeOverride: other,
    })
    expect(r.code).toBe(0)
    expect(existsSync(other)).toBe(false)
    expect(await migrationState()).toBe('ok')
    expect(backups()).toHaveLength(1)
  })

  test('refuses to run from another release or from a worktree', async () => {
    await setup()
    const other = await h.run(['__install', 'd'.repeat(40)], [], {
      origin: { kind: 'release', root: newRoot(), commit },
    })
    expect(other.code).toBe(1)
    const worktree = await h.run(['__install', commit], [], { origin: h.otherWorktree() })
    expect(worktree.code).toBe(1)
    expect(h.calls).toEqual([])
  })
})

// 記録の無い Kurumi Home は、保管ができる前の状態なので、保管と鍵も無い。
const unrecord = () => {
  rmSync(join(h.home, 'home.json'))
  for (const suffix of ['', '-wal', '-shm'])
    rmSync(join(h.home, `connections.db${suffix}`), { force: true })
}
describe.skipIf(!lockSupported)('__install on the first install', () => {
  test('a home without an owner record is refused before anything runs', async () => {
    await setup()
    unrecord()
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('no owner record')
    expect(h.calls).toEqual([])
    expect(existsSync(join(h.home, 'home.json'))).toBe(false)
  })

  test('on a machine without a production home the release creates it with a release owner', async () => {
    await setup('none')
    rmSync(h.home, { recursive: true })
    const r = await install()
    expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).owner).toEqual({
      kind: 'release',
    })
    expect(current()).toBe(newRoot())
    expect(tags()).toEqual(['bun', 'launchctl print', 'docker', 'docker'])
  })
})

const legacyDb = () => join(h.home, 'instances/prod/kurumi.db')
const tablesOf = (file: string) => {
  const db = new Database(file, { readonly: true })
  try {
    return db
      .query<{ name: string }, []>("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name)
  } finally {
    db.close()
  }
}
const breakWrapper = () => {
  mkdirSync(join(h.places.userHome, '.local'), { recursive: true })
  writeFileSync(join(h.places.userHome, '.local/bin'), 'not a directory')
}
const bootstrapped = () => h.calls.filter((c) => c.cmd[1] === 'bootstrap').map((c) => c.cmd[3])

describe.skipIf(!lockSupported)('__install over a home that still has an Instance', () => {
  test('moves the Instance into the home, replaces its plist with the home one, and the host connects', async () => {
    await setup('legacy')
    const r = await install()
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(existsSync(join(h.home, 'instances'))).toBe(false)
    expect(existsSync(join(h.home, 'agents/kurumi'))).toBe(true)
    expect(existsSync(legacyPlist())).toBe(false)
    expect(plist()).toContain(`${h.places.current}/bun`)
    expect(loaded.has(label())).toBe(true)
    expect(loaded.has(legacyLabel('prod'))).toBe(false)
    expect(r.out).toContain('connected')
    expect((await h.run(['show'])).out).toContain('slack user: U9')
  })

  test('a failure after the move puts the Instance back as it was and starts its old host again', async () => {
    await setup('legacy')
    breakSchema(legacyDb(), 'pending')
    breakWrapper()
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('the state before the update is back')
    expect(existsSync(dbPath(h.home))).toBe(false)
    expect(existsSync(join(h.home, 'agents'))).toBe(false)
    expect(tablesOf(legacyDb())).not.toContain('agents')
    expect(existsSync(join(h.home, 'instances/prod/agents/kurumi'))).toBe(true)
    expect(bootstrapped()).toEqual([legacyPlist()])
    expect(loaded.has(legacyLabel('prod'))).toBe(true)
    expect(existsSync(join(h.places.launchAgents, `${label()}.plist`))).toBe(false)
  })

  test('a home root that already holds a DB stops the move, and the rollback leaves the Instance DB alone', async () => {
    await setup('legacy')
    const stray = new Database(dbPath(h.home))
    stray.run('create table stray (v text)')
    stray.close()
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('already exist')
    expect(tablesOf(legacyDb())).toContain('agents')
    expect(tablesOf(legacyDb())).not.toContain('stray')
    expect(tablesOf(dbPath(h.home))).toEqual(['stray'])
    expect(loaded.has(legacyLabel('prod'))).toBe(true)
  })
})
