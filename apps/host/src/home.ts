import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { homeRecordPath } from './paths.ts'

export type Origin =
  | { readonly kind: 'release'; readonly root: string; readonly commit: string }
  | { readonly kind: 'worktree'; readonly root: string; readonly worktree: string }

export type Owner =
  | { readonly kind: 'release' }
  | { readonly kind: 'worktree'; readonly worktree: string }

export type KurumiHome = { readonly path: string; readonly id: string; readonly owner: Owner }

export type Places = {
  readonly userHome: string
  readonly productionHome: string
  readonly releases: string
  readonly current: string
  readonly previous: string
  readonly wrapper: string
  readonly launchAgents: string
  readonly locks: string
  readonly keys: string
}

export const placesOf = (userHome: string): Places => {
  const share = join(userHome, '.local/share/kurumi')
  return {
    userHome,
    productionHome: join(userHome, '.kurumi'),
    releases: join(share, 'releases'),
    current: join(share, 'current'),
    previous: join(share, 'previous'),
    wrapper: join(userHome, '.local/bin/kurumi'),
    launchAgents: join(userHome, 'Library/LaunchAgents'),
    locks: join(share, 'locks'),
    keys: join(share, 'keys'),
  }
}

export class HomeRefused extends Error {}

// 書き終えた file だけを link で現すので、読む側が途中まで書かれた中身を見ることはない。
const placeOnce = (file: string, content: string) => {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, content)
  try {
    linkSync(temp, file)
    return true
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EEXIST') return false
    throw e
  } finally {
    rmSync(temp, { force: true })
  }
}

const worktreeId = (root: string) => {
  const dotGit = join(root, '.git')
  const gitDir = statSync(dotGit).isDirectory()
    ? dotGit
    : resolve(
        root,
        readFileSync(dotGit, 'utf8')
          .replace(/^gitdir:\s*/, '')
          .trim(),
      )
  const file = join(gitDir, 'kurumi-worktree')
  if (!existsSync(file)) placeOnce(file, `${randomUUID()}\n`)
  return readFileSync(file, 'utf8').trim()
}

export const detectOrigin = (root: string): Origin => {
  const releaseFile = join(root, 'release.json')
  if (existsSync(releaseFile)) {
    const parsed: unknown = JSON.parse(readFileSync(releaseFile, 'utf8'))
    const commit =
      typeof parsed === 'object' && parsed !== null && 'commit' in parsed && parsed.commit
    if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit))
      throw new Error(`${releaseFile} has no commit`)
    return { kind: 'release', root, commit }
  }
  if (existsSync(join(root, '.git'))) return { kind: 'worktree', root, worktree: worktreeId(root) }
  throw new Error(`cannot tell where the code runs: ${root} has neither release.json nor .git`)
}

export const homePathOf = (origin: Origin, places: Places, homeOverride: string | undefined) =>
  homeOverride ?? (origin.kind === 'release' ? places.productionHome : join(origin.root, '.kurumi'))

export const detectEntry = () => {
  const origin = detectOrigin(resolve(import.meta.dir, '../../..'))
  const places = placesOf(process.env.KURUMI_USER_HOME ?? homedir())
  return { origin, places, homeOverride: process.env.KURUMI_HOME }
}

const ownerOf = (origin: Origin): Owner =>
  origin.kind === 'release' ? { kind: 'release' } : { kind: 'worktree', worktree: origin.worktree }

const describeOwner = (owner: Owner) =>
  owner.kind === 'release' ? 'a release' : `worktree ${owner.worktree}`

const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path))

// placeOnce の一時ファイルは `<file>.` で始まるので、書きかけの home.json を中身に数えない。
const recordTempPrefix = 'home.json.'

// 鍵のファイル名が id なので、空の Kurumi Home に同時に届いた 2 つの命令が別の id を書いてはいけない。
const writeRecord = (path: string, owner: Owner): KurumiHome => {
  const id = randomBytes(6).toString('hex')
  const file = homeRecordPath(path)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  if (placeOnce(file, `${JSON.stringify({ version: 1, id, owner })}\n`)) return { path, id, owner }
  const winner = readRecord(path)
  if (!winner) throw new Error(`${file} vanished right after another process wrote it`)
  return winner
}

const entriesOf = (path: string) =>
  readdirSync(path).filter((name) => !name.startsWith(recordTempPrefix))

const readRecord = (path: string): KurumiHome | undefined => {
  if (!existsSync(homeRecordPath(path))) return undefined
  const refused = (why: string) => new HomeRefused(`cannot use ${path}: home.json ${why}`)
  let parsed: { id?: unknown; owner?: { kind?: unknown; worktree?: unknown } }
  try {
    parsed = JSON.parse(readFileSync(homeRecordPath(path), 'utf8'))
  } catch {
    throw refused('is not valid JSON')
  }
  const { id, owner } = parsed
  if (typeof id !== 'string') throw refused('has no id')
  if (owner?.kind === 'release') return { path, id, owner: { kind: 'release' } }
  if (owner?.kind === 'worktree' && typeof owner.worktree === 'string')
    return { path, id, owner: { kind: 'worktree', worktree: owner.worktree } }
  throw refused('has no owner')
}

export const isUnrecorded = (path: string) =>
  existsSync(path) && entriesOf(path).length > 0 && !existsSync(homeRecordPath(path))

export const openHome = (
  path: string,
  origin: Origin,
  places: Places,
  mode: 'create' | 'open',
): KurumiHome => {
  const dir = resolve(path)
  const refuse = (why: string) => new HomeRefused(`cannot use ${dir}: ${why}`)
  if (origin.kind === 'worktree' && canonical(dir) === canonical(places.productionHome))
    throw refuse('the production home belongs to a release, not to a worktree')
  const owner = ownerOf(origin)
  if (!existsSync(dir) || entriesOf(dir).length === 0) {
    if (mode === 'open') throw refuse('it does not exist or is empty')
    const created = writeRecord(dir, owner)
    if (describeOwner(created.owner) !== describeOwner(owner))
      throw refuse(`it is owned by ${describeOwner(created.owner)}, not by ${describeOwner(owner)}`)
    return created
  }
  const record = readRecord(dir)
  if (!record) throw refuse('it is not empty and has no owner record')
  if (describeOwner(record.owner) !== describeOwner(owner))
    throw refuse(`it is owned by ${describeOwner(record.owner)}, not by ${describeOwner(owner)}`)
  return { ...record, path: dir }
}
