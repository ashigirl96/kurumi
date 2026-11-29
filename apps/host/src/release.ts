import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { UserError } from './credentials/values.ts'
import type { Origin, Places } from './home.ts'
import type { System } from './system.ts'

export type ReleaseInfo = {
  readonly commit: string
  readonly source: string
  readonly bun: string
}

export const releaseDirOf = (places: Places, commit: string) => join(places.releases, commit)

const git = (system: System, source: string, args: readonly string[]) =>
  system.run({ cmd: ['git', '--git-dir', source, ...args] })

export const sourceOf = async (system: System, origin: Origin): Promise<string> => {
  if (origin.kind === 'release') {
    const { source } = JSON.parse(readFileSync(join(origin.root, 'release.json'), 'utf8'))
    if (typeof source !== 'string') throw new Error('release.json has no source')
    return source
  }
  const r = await system.run({
    cmd: ['git', '-C', origin.root, 'rev-parse', '--git-common-dir'],
  })
  if (r.code !== 0) throw new Error(`git rev-parse failed in ${origin.root}: ${r.stderr.trim()}`)
  return resolve(origin.root, r.stdout.trim())
}

/** origin/main に含まれる commit だけを返す。 */
export const resolveCommit = async (system: System, source: string, rev: string) => {
  const fetch = await git(system, source, ['fetch', 'origin', 'main'])
  if (fetch.code !== 0) throw new Error(`git fetch failed: ${fetch.stderr.trim()}`)
  const parsed = await git(system, source, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${rev}^{commit}`,
  ])
  if (parsed.code !== 0) throw new UserError(`no commit named ${rev} in ${source}`)
  const commit = parsed.stdout.trim()
  const ancestor = await git(system, source, ['merge-base', '--is-ancestor', commit, 'origin/main'])
  if (ancestor.code === 1) throw new UserError(`commit ${commit} is not on origin/main`)
  if (ancestor.code !== 0) throw new Error(`git merge-base failed: ${ancestor.stderr.trim()}`)
  return commit
}

const setWritable = (path: string, writable: boolean) => {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory() && writable) chmodSync(path, stat.mode | 0o200)
  if (stat.isDirectory())
    for (const entry of readdirSync(path)) setWritable(join(path, entry), writable)
  chmodSync(path, writable ? stat.mode | 0o200 : stat.mode & ~0o222)
}

const succeeded = async (run: ReturnType<System['run']>, what: string) => {
  const r = await run
  if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.stderr.trim()}`)
  return r
}

/** 作り途中の directory は release の名前では見えない。失敗したら一時の物を全部消す。 */
const build = async (system: System, places: Places, source: string, commit: string) => {
  const dest = releaseDirOf(places, commit)
  const stem = join(places.releases, `.tmp-${commit}-${crypto.randomUUID().slice(0, 8)}`)
  const archive = `${stem}.tar`
  mkdirSync(stem, { recursive: true })
  try {
    await succeeded(
      git(system, source, ['archive', '--format=tar', '-o', archive, commit]),
      'git archive',
    )
    await succeeded(system.run({ cmd: ['tar', '-x', '-f', archive, '-C', stem] }), 'tar')
    await succeeded(
      system.run({
        cmd: [system.bun, 'install', '--frozen-lockfile', '--production'],
        cwd: stem,
      }),
      'bun install',
    )
    copyFileSync(system.bun, join(stem, 'bun'))
    const version = await succeeded(system.run({ cmd: [system.bun, '--version'] }), 'bun --version')
    const info: ReleaseInfo = { commit, source, bun: version.stdout.trim() }
    writeFileSync(join(stem, 'release.json'), `${JSON.stringify(info, null, 2)}\n`)
    setWritable(stem, false)
    renameSync(stem, dest)
  } catch (e) {
    setWritable(stem, true)
    rmSync(stem, { recursive: true, force: true })
    throw e
  } finally {
    rmSync(archive, { force: true })
  }
  return dest
}

export const ensureRelease = async (
  system: System,
  places: Places,
  source: string,
  commit: string,
) => {
  const dest = releaseDirOf(places, commit)
  if (existsSync(join(dest, 'release.json'))) return dest
  mkdirSync(places.releases, { recursive: true })
  return build(system, places, source, commit)
}

const targetOf = (link: string) => {
  try {
    return readlinkSync(link)
  } catch {
    return undefined
  }
}

const commitOf = (link: string) => {
  const name = basename(targetOf(link) ?? '')
  return /^[0-9a-f]{40}$/.test(name) ? name : undefined
}

export const currentCommit = (places: Places) => commitOf(places.current)

export const previousCommit = (places: Places) => commitOf(places.previous)

// rename(2) は symlink 自体を置き換える。シェルの `mv -h` が呼ぶのと同じ呼び出し。
const replaceLink = (link: string, target: string) => {
  const temp = `${link}.new`
  mkdirSync(dirname(link), { recursive: true })
  rmSync(temp, { force: true })
  symlinkSync(target, temp)
  renameSync(temp, link)
}

/** 切り替える前の行き先を `previous` に残す。同じ所への切り替えでは残さない。 */
export const switchCurrent = (places: Places, target: string) => {
  const old = targetOf(places.current)
  if (old !== undefined && old !== target) replaceLink(places.previous, old)
  replaceLink(places.current, target)
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** 中身は release によらないので、何度書いても同じになる。 */
export const writeWrapper = (places: Places) => {
  const current = shellQuote(places.current)
  const script = `#!/bin/sh
export KURUMI_USER_HOME=${shellQuote(places.userHome)}
current=${current}
if [ "\${1:-}" = __complete ]; then
  shift
  exec "$current/bun" --no-env-file "$current/apps/host/src/complete.ts" "$@"
fi
exec "$current/bun" --no-env-file "$current/apps/host/src/cli.ts" "$@"
`
  const temp = `${places.wrapper}.new`
  mkdirSync(dirname(places.wrapper), { recursive: true })
  writeFileSync(temp, script, { mode: 0o755 })
  chmodSync(temp, 0o755)
  renameSync(temp, places.wrapper)
}

/** 今のものと直前のものを守り、残りは新しい順に、合わせて `total` 個になるまで残す。 */
export const pruneReleases = (places: Places, protectedCommits: readonly string[], total = 3) => {
  if (!existsSync(places.releases)) return []
  const found = readdirSync(places.releases)
    .filter((name) => /^[0-9a-f]{40}$/.test(name))
    .map((name) => ({ name, at: lstatSync(join(places.releases, name)).mtimeMs }))
    .toSorted((a, b) => b.at - a.at)
    .map((r) => r.name)
  const kept = new Set(protectedCommits)
  for (const name of found) if (kept.size < total) kept.add(name)
  const removed = found.filter((name) => !kept.has(name))
  for (const name of removed) {
    const dir = join(places.releases, name)
    setWritable(dir, true)
    rmSync(dir, { recursive: true, force: true })
  }
  return removed
}

export type InstallFlags = {
  readonly now: boolean
  readonly rebuildImage: boolean
  readonly adopt: boolean
}

export const installArgv = (commit: string, flags: InstallFlags) => [
  '__install',
  commit,
  ...(flags.now ? ['--now'] : []),
  ...(flags.rebuildImage ? ['--rebuild-image'] : []),
  ...(flags.adopt ? ['--adopt'] : []),
]

const heldSignals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const

export const holdSignals = (onSignal: () => void) => {
  for (const s of heldSignals) process.on(s, onSignal)
  return () => {
    for (const s of heldSignals) process.off(s, onSignal)
  }
}

/** 新しい release の CLI に入れる部分を任せ、その終了コードを返す。 */
export const update = async (
  system: System,
  origin: Origin,
  places: Places,
  options: { readonly rev: string; readonly flags: InstallFlags },
) => {
  const source = await sourceOf(system, origin)
  const commit = await resolveCommit(system, source, options.rev)
  const dir = await ensureRelease(system, places, source, commit)
  // 端末のシグナルは子にも届く。親が先に終わると、子が動いたままシェルに戻り、終了コードも失われる。
  const unhold = holdSignals(() => {})
  try {
    const { code } = await system.run({
      cmd: [
        join(dir, 'bun'),
        '--no-env-file',
        join(dir, 'apps/host/src/cli.ts'),
        ...installArgv(commit, options.flags),
      ],
      env: { KURUMI_USER_HOME: places.userHome, KURUMI_HOME: undefined },
      inherit: true,
    })
    return code
  } finally {
    unhold()
  }
}
