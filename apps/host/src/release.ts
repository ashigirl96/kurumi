import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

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

const lockTree = (path: string) => {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) for (const entry of readdirSync(path)) lockTree(join(path, entry))
  chmodSync(path, stat.mode & ~0o222)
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
    lockTree(stem)
    renameSync(stem, dest)
  } catch (e) {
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
  const { code } = await system.run({
    cmd: [
      join(dir, 'bun'),
      '--no-env-file',
      join(dir, 'apps/host/src/cli.ts'),
      ...installArgv(commit, options.flags),
    ],
    env: { KURUMI_USER_HOME: places.userHome },
    inherit: true,
  })
  return code
}
