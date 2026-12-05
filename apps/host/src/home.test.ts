import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { detectOrigin } from '@kurumi/home/home'

import { harness } from './cli-harness.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => h.cleanup())

const commit = 'a'.repeat(40)
const record = (home: string) => JSON.parse(readFileSync(join(home, 'home.json'), 'utf8'))

describe('detectOrigin', () => {
  test('a checkout with a .git directory is a worktree whose id stays the same', () => {
    const root = join(h.dir, 'checkout')
    mkdirSync(join(root, '.git'), { recursive: true })
    const first = detectOrigin(root)
    expect(first.kind).toBe('worktree')
    expect(detectOrigin(root)).toEqual(first)
  })

  test('a linked worktree keeps its id in the git dir its .git file points at', () => {
    const root = join(h.dir, 'linked')
    const gitDir = join(h.dir, 'main/.git/worktrees/linked')
    mkdirSync(root, { recursive: true })
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(root, '.git'), `gitdir: ${gitDir}\n`)
    const origin = detectOrigin(root)
    expect(origin.kind === 'worktree' && origin.worktree).toBe(
      readFileSync(join(gitDir, 'kurumi-worktree'), 'utf8').trim(),
    )
  })

  test('processes started together in a new checkout all get the one id it keeps', async () => {
    const root = join(h.dir, 'fresh')
    mkdirSync(join(root, '.git'), { recursive: true })
    const script = `
      import { detectOrigin } from ${JSON.stringify(Bun.resolveSync('@kurumi/home/home', import.meta.dir))}
      const [root, at] = process.argv.slice(1)
      while (Date.now() < Number(at)) {}
      const origin = detectOrigin(root)
      console.log(origin.kind === 'worktree' ? origin.worktree : '')
    `
    const at = String(Date.now() + 1500)
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn(['bun', '--no-env-file', '-e', script, root, at], {
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const ids = await Promise.all(
      procs.map(async (p) => (await new Response(p.stdout).text()).trim()),
    )
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual(procs.map(() => 0))
    expect(new Set(ids)).toEqual(
      new Set([readFileSync(join(root, '.git/kurumi-worktree'), 'utf8').trim()]),
    )
  })

  test('release.json makes a release and a place with neither is an error', () => {
    const root = join(h.dir, 'rel')
    mkdirSync(root)
    expect(() => detectOrigin(root)).toThrow('cannot tell where the code runs')
    writeFileSync(join(root, 'release.json'), JSON.stringify({ commit }))
    expect(detectOrigin(root)).toEqual({ kind: 'release', root, commit })
  })
})

describe('choosing and claiming a Kurumi Home', () => {
  test('a worktree origin uses <root>/.kurumi and records its owner and an id', async () => {
    const root = join(h.dir, 'checkout')
    mkdirSync(join(root, '.git'), { recursive: true })
    const origin = detectOrigin(root)
    expect(
      (await h.run(['connection', 'list'], [], { origin, homeOverride: undefined })).code,
    ).toBe(0)
    const written = record(join(root, '.kurumi'))
    expect(written.id).toMatch(/^[0-9a-f]{12}$/)
    expect(written.owner).toEqual({
      kind: 'worktree',
      worktree: origin.kind === 'worktree' && origin.worktree,
    })
  })

  test('a release origin uses the production home of the user home and records a release owner', async () => {
    const over = { origin: h.releaseOrigin(), homeOverride: undefined }
    expect((await h.run(['connection', 'list'], [], over)).code).toBe(0)
    expect(record(h.places.productionHome).owner).toEqual({ kind: 'release' })
    expect((await h.run(['connection', 'list'], [], over)).code).toBe(0)
  })

  test('a command that opens no home does not create one', async () => {
    expect((await h.run(['completion', 'zsh'])).code).toBe(0)
    expect(existsSync(join(h.home, 'home.json'))).toBe(false)
  })

  test('another worktree and a release are refused a home they do not own', async () => {
    await h.run(['migrate'])
    for (const origin of [h.otherWorktree(), h.releaseOrigin()]) {
      const refused = await h.run(['connection', 'list'], [], { origin })
      expect(refused.code).toBe(1)
      expect(refused.err).toContain(h.home)
      expect(refused.err).toContain('owned by')
    }
    expect((await h.run(['show'])).out).toContain('host: stopped')
  })

  test('a worktree is refused a home owned by a release, and writes nothing into it', async () => {
    const home = h.places.productionHome
    await h.run(['connection', 'list'], [], { origin: h.releaseOrigin(), homeOverride: home })
    const refused = await h.run(['migrate'], [], { homeOverride: home })
    expect(refused.code).toBe(1)
    expect(existsSync(join(home, 'kurumi.db'))).toBe(false)
  })

  test('a non-empty directory without a record is refused and left alone', async () => {
    const home = join(h.dir, 'stray')
    mkdirSync(home)
    writeFileSync(join(home, 'note.txt'), '{}')
    const refused = await h.run(['connection', 'list'], [], { homeOverride: home })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('no owner record')
    expect(existsSync(join(home, 'home.json'))).toBe(false)
  })

  test('a worktree never claims the production home, even when it does not exist yet', async () => {
    const refused = await h.run(['connection', 'list'], [], {
      homeOverride: h.places.productionHome,
    })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('production home')
    expect(existsSync(h.places.productionHome)).toBe(false)
  })
})

describe('openHome on an empty home reached by many processes at once', () => {
  test('every process gets the id that home.json ends up with', async () => {
    const script = `
      import { openHome } from ${JSON.stringify(Bun.resolveSync('@kurumi/home/home', import.meta.dir))}
      const [path, at] = process.argv.slice(1)
      const origin = { kind: 'release', root: '/unused', commit: ${JSON.stringify(commit)} }
      while (Date.now() < Number(at)) {}
      console.log(openHome(path, origin, { productionHome: '/unused' }, 'create').id)
    `
    const home = join(h.dir, 'race-home')
    mkdirSync(home)
    const at = String(Date.now() + 1500)
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn(['bun', '--no-env-file', '-e', script, home, at], {
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const ids = await Promise.all(
      procs.map(async (p) => (await new Response(p.stdout).text()).trim()),
    )
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual(procs.map(() => 0))
    expect(new Set(ids)).toEqual(new Set([record(home).id]))
  })
})
