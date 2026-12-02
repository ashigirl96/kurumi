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

import { breakSchema, harness, tokens } from './cli-harness.ts'
import type { Responder } from './cli-harness.ts'
import { dbLayer } from './db.ts'
import { lockSupported, release, tryLock } from './lock.ts'
import { hostLockPath, instanceDbPath } from './paths.ts'
import { newTurn } from './test-support.ts'

const commit = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const uid = process.getuid!()
const label = (name: string) => `dev.kurumi.host.${name}`

type Behavior = {
  verifyCode: number
  imageFails: boolean
  connects: (instance: string) => boolean
  stubborn: boolean
  docker: Responder | undefined
}

let h: ReturnType<typeof harness>
let behavior: Behavior
const loaded = new Set<string>()
const holders = new Map<string, number>()

const reset = () => {
  Bun.spawnSync(['chmod', '-R', 'u+w', h.dir])
  for (const fd of holders.values()) release(fd)
  holders.clear()
  loaded.clear()
  h.cleanup()
}
afterEach(reset)

const launchd: Responder = ({ cmd }) => {
  const [program, sub = '', target = ''] = cmd
  if (cmd.some((c) => c.endsWith('apps/host/src/main.ts')))
    return { code: behavior.verifyCode, stderr: behavior.verifyCode === 11 ? '' : 'boom' }
  if (program === 'launchctl') {
    const name = (target.split('/').at(-1) ?? '').replace(/^dev\.kurumi\.host\.|\.plist$/g, '')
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
      const plistName = (cmd[3] ?? '').split('/').at(-1) ?? ''
      const instance = plistName.replace(/^dev\.kurumi\.host\.|\.plist$/g, '')
      loaded.add(instance)
      if (behavior.connects(instance)) {
        const log = join(h.home, 'instances', instance, 'logs/host.log')
        mkdirSync(join(log, '..'), { recursive: true })
        writeFileSync(log, '{"event":"connected"}\n', { flag: 'a' })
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

const setup = async (names: readonly string[] = ['prod', 'sub'], kind: 'release' = 'release') => {
  behavior = {
    verifyCode: 11,
    imageFails: false,
    connects: () => true,
    stubborn: false,
    docker: undefined,
  }
  h = harness(kind, launchd)
  await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model])
  for (const name of names) {
    await h.run(['instance', 'create', name])
    loaded.add(name)
    mkdirSync(h.places.launchAgents, { recursive: true })
    writeFileSync(join(h.places.launchAgents, `${label(name)}.plist`), `old ${name}`)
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

const plist = (name: string) =>
  readFileSync(join(h.places.launchAgents, `${label(name)}.plist`), 'utf8')
const current = () => (existsSync(h.places.current) ? readlinkSync(h.places.current) : undefined)
const backups = () => readdirSync(join(h.home, 'backups'))
const tag = (cmd: readonly string[]) =>
  cmd[0] === 'launchctl' ? `${cmd[0]} ${cmd[1]}` : (cmd[0] ?? '').replace(/^.*\/bun$/, 'bun')
const tags = () => h.calls.map((c) => tag(c.cmd))
const endState = () => ({
  current: current(),
  plists: [plist('prod'), plist('sub')],
  image: readFileSync(join(h.home, 'images', commit), 'utf8'),
  loaded: [...loaded].toSorted(),
})
const normalized = (state: ReturnType<typeof endState>) =>
  JSON.parse(JSON.stringify(state).replaceAll(h.dir, '<dir>'))
const migrationState = async (name: string) => {
  const r = await h.run(['instance', 'show', name])
  return r.code === 0 ? 'ok' : r.err
}

const startTurn = (instance: string) =>
  Effect.runPromise(
    newTurn('m1').pipe(
      Effect.tap((id) => transitionTurn(id, 'queued', 'running')),
      Effect.provide(dbLayer(instanceDbPath(h.home, instance), 'check')),
    ),
  )

const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const
const listeners = () => signals.map((s) => process.listenerCount(s))

const endTurns = (instance: string) => {
  const db = new Database(instanceDbPath(h.home, instance))
  db.run("UPDATE turns SET state = 'completed'")
  db.close()
}

describe.skipIf(!lockSupported)('__install', () => {
  test('happy path: runs the steps in order and leaves the new release running', async () => {
    await setup()
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    const r = await install()
    expect(r.code).toBe(0)

    expect(tags()).toEqual([
      'bun',
      'launchctl print',
      'launchctl print',
      'launchctl bootout',
      'launchctl bootout',
      'docker',
      'docker',
      'plutil',
      'launchctl bootstrap',
      'plutil',
      'launchctl bootstrap',
    ])
    expect(h.calls[0]!.cmd).toEqual([
      join(newRoot(), 'bun'),
      '--no-env-file',
      join(newRoot(), 'apps/host/src/main.ts'),
      '--instance',
      'kurumi-update-check',
    ])
    expect(h.calls[0]!.env?.KURUMI_HOME).toBeDefined()
    expect(h.calls[3]!.cmd[2]).toBe(`gui/${uid}/${label('prod')}`)

    expect(current()).toBe(newRoot())
    expect(readFileSync(h.places.wrapper, 'utf8')).toContain('__complete')
    expect(statSync(h.places.wrapper).mode & 0o111).not.toBe(0)
    expect(readFileSync(join(h.home, 'images', commit), 'utf8')).toBe('sha256:abc123\n')
    expect(backups()).toHaveLength(1)
    const backup = join(h.home, 'backups', backups()[0]!)
    expect(backup).toMatch(new RegExp(`Z-${previous}-to-${commit}$`))
    expect(existsSync(join(backup, 'credentials.json'))).toBe(true)
    for (const name of ['prod', 'sub'])
      expect(existsSync(join(backup, 'instances', name, 'kurumi.db'))).toBe(true)
    expect(existsSync(join(backup, 'connections.db'))).toBe(true)
    expect(readdirSync(backup, { recursive: true }).some((f) => String(f).endsWith('.key'))).toBe(
      false,
    )
    expect(await migrationState('prod')).toBe('ok')
    for (const name of ['prod', 'sub']) {
      expect(plist(name)).toContain(`${h.places.current}/bun`)
      expect(loaded.has(name)).toBe(true)
    }
    expect(r.out).toContain('connected prod')
  })

  test('the update turns the instructions of an earlier release into the agent CLAUDE.md and keeps them for a rollback', async () => {
    await setup()
    const agent = join(h.home, 'instances/prod/agents/kurumi')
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

  test('a rerun after a run that died with the hosts booted out rewrites the plists and restarts them', async () => {
    await setup()
    loaded.clear()
    const r = await install()
    expect(r.code).toBe(0)
    for (const name of ['prod', 'sub']) {
      expect(plist(name)).toContain(`${h.places.current}/bun`)
      expect(loaded.has(name)).toBe(true)
      expect(r.out).toContain(`connected ${name}`)
    }
  })

  test('a run that fails, then dies after bootout, then runs again ends like a clean run', async () => {
    await setup()
    expect((await install()).code).toBe(0)
    const clean = normalized(endState())
    reset()

    await setup()
    behavior.connects = (instance) => instance === 'prod'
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
    holders.set('prod', tryLock(hostLockPath(h.home, 'prod'))!)
    await startTurn('prod')
    const during: number[][] = []
    h.clock.onSleep = () => {
      during.push(listeners())
      endTurns('prod')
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
    expect(loaded.size).toBe(2)
  })

  test('a CLI write holding the shared lock is refused before anything is stopped', async () => {
    await setup()
    const fd = tryLock(join(h.home, 'update.lock'), 'shared')!
    const r = await install()
    release(fd)
    expect(r.code).toBe(1)
    expect(r.err).toContain('a CLI command')
    expect(tags()).toEqual(['bun'])
    expect(loaded.size).toBe(2)
  })

  test('a foreground host (host lock held, label not loaded) is refused and named', async () => {
    await setup()
    loaded.delete('sub')
    holders.set('sub', tryLock(hostLockPath(h.home, 'sub'))!)
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('sub')
    expect(r.err).toContain('foreground')
    expect(tags()).not.toContain('launchctl bootout')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(existsSync(join(h.home, 'backups'))).toBe(false)
  })

  test('a host that launchd runs without a plist is refused and named, before anything is stopped', async () => {
    await setup()
    rmSync(join(h.places.launchAgents, `${label('sub')}.plist`))
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('kurumi launch-agent install sub')
    expect(tags()).not.toContain('launchctl bootout')
    expect(loaded.size).toBe(2)
    expect(current()).toBe(join(h.places.releases, previous))
    expect(existsSync(join(h.home, 'backups'))).toBe(false)
  })

  test('running turns are waited for; past the limit the update gives up without changes', async () => {
    await setup()
    holders.set('prod', tryLock(hostLockPath(h.home, 'prod'))!)
    await startTurn('prod')
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('--now')
    expect(h.clock.ms).toBeGreaterThanOrEqual(15 * 60_000)
    expect(tags()).not.toContain('launchctl bootout')
    expect(loaded.size).toBe(2)
    expect(current()).toBe(join(h.places.releases, previous))
  })

  test('the update goes on once the turns have ended', async () => {
    await setup()
    holders.set('prod', tryLock(hostLockPath(h.home, 'prod'))!)
    await startTurn('prod')
    let sleeps = 0
    h.clock.onSleep = () => {
      if (++sleeps === 3) endTurns('prod')
    }
    expect((await install()).code).toBe(0)
    expect(h.clock.ms).toBe(3 * 2000)
  })

  test('--now does not wait for turns', async () => {
    await setup()
    holders.set('prod', tryLock(hostLockPath(h.home, 'prod'))!)
    await startTurn('prod')
    expect((await install('--now')).code).toBe(0)
    expect(h.clock.ms).toBeLessThan(2000)
  })

  test('a turn left running by a stopped host does not hold the update', async () => {
    await setup()
    loaded.delete('sub')
    await startTurn('sub')
    expect((await install()).code).toBe(0)
    expect(h.clock.ms).toBeLessThan(2000)
  })

  test('an image failure puts everything back: DBs, ledger, current, LaunchAgents', async () => {
    await setup()
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    const ledger = readFileSync(join(h.home, 'credentials.json'), 'utf8')
    behavior.imageFails = true
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('docker build failed')
    expect(r.err).toContain('the state before the update is back')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(readFileSync(join(h.home, 'credentials.json'), 'utf8')).toBe(ledger)
    expect(plist('prod')).toBe('old prod')
    expect(await migrationState('prod')).toContain('pending')
    expect(h.calls.filter((c) => c.cmd[1] === 'bootstrap').map((c) => c.cmd[3])).toEqual([
      join(h.places.launchAgents, `${label('prod')}.plist`),
      join(h.places.launchAgents, `${label('sub')}.plist`),
    ])
    expect(loaded.size).toBe(2)
    expect(existsSync(join(h.home, 'images', commit))).toBe(false)
    const fd = tryLock(join(h.home, 'update.lock'))
    expect(fd).toBeDefined()
    release(fd!)
  })

  test('a failure after the store was migrated puts the store back, and leaves the key file where it is', async () => {
    await setup()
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
    expect(readFileSync(join(h.places.keys, keyName!), 'utf8')).toBe(keyBytes)
  })

  test('a migration failure restores the DBs that were already migrated', async () => {
    await setup()
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    breakSchema(instanceDbPath(h.home, 'sub'), 'unknown')
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('the state before the update is back')
    expect(await migrationState('prod')).toContain('pending')
    expect(current()).toBe(join(h.places.releases, previous))
    expect(loaded.size).toBe(2)
    expect(h.calls.filter((c) => c.cmd[1] === 'bootstrap')).toHaveLength(2)
  })

  test('a host that keeps its lock after bootout is rolled back', async () => {
    await setup()
    behavior.stubborn = true
    holders.set('prod', tryLock(hostLockPath(h.home, 'prod'))!)
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('kept its lock')
    expect(h.clock.ms).toBeGreaterThanOrEqual(30_000)
    expect(current()).toBe(join(h.places.releases, previous))
    expect(loaded.size).toBe(2)
  })

  test('a host that does not connect is booted out and reported; DB and current stay new', async () => {
    await setup()
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    behavior.connects = (instance) => instance === 'prod'
    const r = await install()
    expect(r.code).toBe(1)
    expect(loaded.has('prod')).toBe(true)
    expect(loaded.has('sub')).toBe(false)
    expect(r.err).toContain(join(h.home, 'instances/sub/logs/host.log'))
    expect(r.err).toContain(join(h.places.releases, previous))
    expect(r.err).toContain(join(h.home, 'backups', backups()[0]!))
    expect(r.err).toContain('are lost')
    expect(current()).toBe(newRoot())
    expect(await migrationState('prod')).toBe('ok')
    expect(h.calls.at(-1)!.cmd.slice(0, 2)).toEqual(['launchctl', 'bootout'])
  })

  test('after a rerun, the hand-restore text names the backup taken before the migrations', async () => {
    await setup()
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    behavior.connects = (instance) => instance === 'prod'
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
    behavior.connects = (instance) => instance === 'prod'
    const r = await install()
    expect(r.code).toBe(1)
    const own = backups().find((b) => b !== rolledBack)!
    expect(r.err).toContain(`backup: ${join(h.home, 'backups', own)}`)
    expect(r.err).not.toContain(rolledBack!)
  })

  test('only the old connection line does not count: the log is read after its earlier size', async () => {
    await setup(['prod'])
    const log = join(h.home, 'instances/prod/logs/host.log')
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
    behavior.connects = (instance) => instance === 'prod'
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
    breakSchema(instanceDbPath(h.home, 'prod'), 'pending')
    const other = join(h.dir, 'other-home')
    const r = await h.run(['__install', commit], [], {
      origin: { kind: 'release', root: newRoot(), commit },
      homeOverride: other,
    })
    expect(r.code).toBe(0)
    expect(existsSync(other)).toBe(false)
    expect(await migrationState('prod')).toBe('ok')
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
const dockerResources: Responder = ({ cmd }) => {
  const filter = cmd.at(-1)
  if (cmd[1] === 'ps') return { stdout: filter === 'label=kurumi.agent=prod' ? 'c1\nc2\n' : '' }
  if (cmd[1] === 'network' && cmd[2] === 'ls')
    return { stdout: filter === 'label=kurumi.relay=prod' ? 'n1\n' : '' }
  return undefined
}

const interimLedger = () => {
  const file = join(h.home, 'credentials.json')
  const { credentials } = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ credentials }))
  return readFileSync(file, 'utf8')
}

describe.skipIf(!lockSupported)('__install on the first install', () => {
  test('a home without an owner record is refused without --adopt, before anything runs', async () => {
    await setup(['prod'])
    unrecord()
    const r = await install()
    expect(r.code).toBe(1)
    expect(r.err).toContain('--adopt')
    expect(h.calls).toEqual([])
    expect(existsSync(join(h.home, 'home.json'))).toBe(false)
  })

  test('--adopt records the home, versions the ledger and removes the old Docker names', async () => {
    await setup(['prod'])
    behavior.docker = dockerResources
    unrecord()
    interimLedger()
    const r = await install('--adopt')
    expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).owner).toEqual({
      kind: 'release',
    })
    expect(JSON.parse(readFileSync(join(h.home, 'credentials.json'), 'utf8')).version).toBe(1)
    const docker = h.calls.filter((c) => c.cmd[0] === 'docker').map((c) => c.cmd.join(' '))
    expect(docker).toContain('docker rm -f kurumi-relay-prod')
    expect(docker).toContain('docker rm -f c1 c2')
    expect(docker).toContain('docker network rm n1')
    expect(await migrationState('prod')).toBe('ok')
  })

  test('a failure after adopting puts the record and the old ledger back', async () => {
    await setup(['prod'])
    unrecord()
    const ledger = interimLedger()
    breakSchema(instanceDbPath(h.home, 'prod'), 'unknown')
    const r = await install('--adopt')
    expect(r.code).toBe(1)
    expect(existsSync(join(h.home, 'home.json'))).toBe(false)
    expect(readFileSync(join(h.home, 'credentials.json'), 'utf8')).toBe(ledger)
    expect(h.calls.some((c) => c.cmd[0] === 'docker' && c.cmd[1] === 'rm')).toBe(false)
  })

  test('on a machine without a production home the release creates it with a release owner', async () => {
    await setup([])
    rmSync(h.home, { recursive: true })
    const r = await install()
    expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).owner).toEqual({
      kind: 'release',
    })
    expect(current()).toBe(newRoot())
    expect(tags()).toEqual(['bun', 'docker', 'docker'])
  })
})
