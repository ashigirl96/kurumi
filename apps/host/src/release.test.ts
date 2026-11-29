import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { type Responder, harness } from './cli-harness.ts'
import { switchCurrent, writeWrapper } from './release.ts'

const sha = 'c'.repeat(40)

let h: ReturnType<typeof harness>
afterEach(() => {
  Bun.spawnSync(['chmod', '-R', 'u+w', h.dir])
  h.cleanup()
})

const source = () => join(h.dir, 'repo/.git')

const scripted =
  ({ onMain = true, installCode = 0, handoffCode = 0 } = {}): Responder =>
  ({ cmd }) => {
    if (cmd.includes('--git-common-dir')) return { stdout: `${source()}\n` }
    if (cmd[0] === 'git') {
      const sub = cmd[3]
      if (sub === 'rev-parse') return { stdout: `${sha}\n` }
      if (sub === 'merge-base') return { code: onMain ? 0 : 1 }
      return undefined
    }
    if (cmd[1] === 'install') return { code: installCode, stderr: installCode ? 'no network' : '' }
    if (cmd[1] === '--version') return { stdout: '1.4.4\n' }
    if (cmd[3] === '__install') return { code: handoffCode }
    return undefined
  }

const releaseDir = () => join(h.places.releases, sha)

describe('update (building a release)', () => {
  test('a commit that is not on origin/main builds nothing and hands off nothing', async () => {
    h = harness('worktree', scripted({ onMain: false }))
    const r = await h.run(['update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('not on origin/main')
    expect(h.calls.some((c) => c.cmd[1] === 'archive' || c.cmd[1] === 'install')).toBe(false)
    expect(existsSync(h.places.releases)).toBe(false)
  })

  test('builds with archive, tar, install in order, ends read-only with release.json and the copied bun, then hands off with the flags', async () => {
    h = harness('worktree', scripted({ handoffCode: 5 }))
    const r = await h.run(['update', '--now', '--rebuild-image', '--adopt'])
    expect(r.code).toBe(5)

    const [common, fetch, parse, ancestor, archive, tar, install, version, handoff] = h.calls
    expect(common!.cmd).toEqual(['git', '-C', h.origin.root, 'rev-parse', '--git-common-dir'])
    expect(fetch!.cmd).toEqual(['git', '--git-dir', source(), 'fetch', 'origin', 'main'])
    expect(parse!.cmd.slice(3)).toEqual([
      'rev-parse',
      '--verify',
      '--end-of-options',
      'origin/main^{commit}',
    ])
    expect(ancestor!.cmd.slice(3)).toEqual(['merge-base', '--is-ancestor', sha, 'origin/main'])
    expect(archive!.cmd.slice(0, 4)).toEqual(['git', '--git-dir', source(), 'archive'])
    expect(archive!.cmd.at(-1)).toBe(sha)
    expect(tar!.cmd[0]).toBe('tar')
    const stem = tar!.cmd.at(-1)!
    expect(stem.startsWith(join(h.places.releases, `.tmp-${sha}-`))).toBe(true)
    expect(install!.cmd).toEqual([h.systemBun, 'install', '--frozen-lockfile', '--production'])
    expect(install!.cwd).toBe(stem)
    expect(version!.cmd).toEqual([h.systemBun, '--version'])

    const dir = releaseDir()
    expect(JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'))).toEqual({
      commit: sha,
      source: source(),
      bun: '1.4.4',
    })
    expect(readFileSync(join(dir, 'bun'), 'utf8')).toBe('fake bun')
    for (const file of [dir, join(dir, 'release.json'), join(dir, 'bun')])
      expect(statSync(file).mode & 0o222).toBe(0)
    expect(readdirSync(h.places.releases)).toEqual([sha])

    expect(handoff!.cmd).toEqual([
      join(dir, 'bun'),
      '--no-env-file',
      join(dir, 'apps/host/src/cli.ts'),
      '__install',
      sha,
      '--now',
      '--rebuild-image',
      '--adopt',
    ])
    expect(handoff!.env).toStrictEqual({
      KURUMI_USER_HOME: h.places.userHome,
      KURUMI_HOME: undefined,
    })
    expect(handoff!.inherit).toBe(true)
  })

  test('holds Ctrl-C, SIGHUP and SIGTERM while the installer runs, and returns its code', async () => {
    const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const
    const listeners = () => signals.map((s) => process.listenerCount(s))
    const before = listeners()
    let during: number[] = []
    const base = scripted()
    h = harness('worktree', ({ cmd }) => {
      if (cmd[3] !== '__install') return base({ cmd })
      during = listeners()
      for (const s of signals) process.emit(s)
      return { code: 130 }
    })
    const r = await h.run(['update'])
    expect(r.code).toBe(130)
    expect(during.map((n, i) => n - before[i]!)).toEqual([1, 1, 1])
    expect(listeners()).toEqual(before)
  })

  test('a second run with the same commit reuses the release and hands off again', async () => {
    h = harness('worktree', scripted())
    await h.run(['update'])
    h.calls.length = 0
    expect((await h.run(['update'])).code).toBe(0)
    expect(h.calls.some((c) => c.cmd[1] === 'archive' || c.cmd[1] === 'install')).toBe(false)
    expect(h.calls.at(-1)!.cmd.slice(3, 5)).toEqual(['__install', sha])
    expect(readdirSync(h.places.releases)).toEqual([sha])
  })

  test('a failing install leaves no release and no temporary directory, and hands off nothing', async () => {
    h = harness('worktree', scripted({ installCode: 1 }))
    const r = await h.run(['update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('bun install failed')
    expect(readdirSync(h.places.releases)).toEqual([])
    expect(h.calls.some((c) => c.cmd[3] === '__install')).toBe(false)
  })

  test('a failure after the tree was made read-only reports it and leaves no temporary directory', async () => {
    h = harness('worktree', scripted())
    mkdirSync(h.places.releases, { recursive: true })
    writeFileSync(releaseDir(), 'in the way')
    const r = await h.run(['update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('rename')
    expect(readdirSync(h.places.releases)).toEqual([sha])
  })

  test('a release takes its source repository from release.json and builds the commit asked for', async () => {
    h = harness('release', scripted())
    mkdirSync(h.origin.root, { recursive: true })
    writeFileSync(join(h.origin.root, 'release.json'), JSON.stringify({ source: source() }))
    expect((await h.run(['update', '--commit', 'v1'])).code).toBe(0)
    expect(h.calls.some((c) => c.cmd.includes('--git-common-dir'))).toBe(false)
    expect(h.calls[0]!.cmd).toEqual(['git', '--git-dir', source(), 'fetch', 'origin', 'main'])
    expect(h.calls[1]!.cmd.at(-1)).toBe('v1^{commit}')
  })
})

describe('wrapper and current', () => {
  test('the wrapper runs current/bun with --no-env-file, routes __complete to complete.ts and bakes in the user home', async () => {
    h = harness('worktree')
    const weird = { ...h.places, userHome: `${h.places.userHome}/it's here` }
    const release = join(h.dir, 'rel')
    mkdirSync(release)
    writeFileSync(join(release, 'bun'), '#!/bin/sh\necho "$KURUMI_USER_HOME|$*"\n', { mode: 0o755 })
    switchCurrent(weird, release)
    writeWrapper(weird)
    const run = async (...args: string[]) =>
      (
        await new Response(Bun.spawn([weird.wrapper, ...args], { stdout: 'pipe' }).stdout).text()
      ).trim()
    expect(await run('instance', 'list')).toBe(
      `${weird.userHome}|--no-env-file ${weird.current}/apps/host/src/cli.ts instance list`,
    )
    expect(await run('__complete', 'instance', 'show', '')).toBe(
      `${weird.userHome}|--no-env-file ${weird.current}/apps/host/src/complete.ts instance show`,
    )
  })

  test('switching current replaces the link itself and never writes into the old release', () => {
    h = harness('worktree')
    const [a, b] = ['a', 'b'].map((n) => join(h.dir, n))
    for (const dir of [a!, b!]) mkdirSync(dir)
    switchCurrent(h.places, a!)
    switchCurrent(h.places, b!)
    switchCurrent(h.places, b!)
    expect(readlinkSync(h.places.current)).toBe(b!)
    expect(readlinkSync(h.places.previous)).toBe(a!)
    expect(readdirSync(a!)).toEqual([])
    expect(readdirSync(b!)).toEqual([])
  })
})
