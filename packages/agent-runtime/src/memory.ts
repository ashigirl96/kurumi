import { FFIType, dlopen } from 'bun:ffi'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { openWithoutLinks, readTranscript } from './transcript.ts'

const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = constants
const execFileAsync = promisify(execFile)

/** 控えを残す回数 */
export const backupsKept = 14

export const memoryDir = (agentDir: string) => join(agentDir, 'work', 'memory')
// コンテナが mount する場所（work・home・sessions・config）の外なので、エージェントは届かない。
export const backupsDir = (agentDir: string) => join(agentDir, 'memory-backups')

// `root` の下を `prefix` から辿る。エージェントが差し替えられる `memory` 自体も、`root` からの経路に含めてリンクを拒む。
type Place = { readonly root: string; readonly prefix: readonly string[] }
export const liveMemory = (agentDir: string): Place => ({
  root: join(agentDir, 'work'),
  prefix: ['memory'],
})
const memoryIn = (workspaceDir: string): Place => ({ root: workspaceDir, prefix: ['memory'] })
const hostDir = (root: string): Place => ({ root, prefix: [] })

type Snapshot = Map<string, Buffer>

// Memory はエージェントが書けるので、リンクも FIFO もたどらず、ふつうのファイルだけを数える。
const snapshotOf = async ({ root, prefix }: Place): Promise<Snapshot> => {
  const found: Snapshot = new Map()
  const walk = async (parts: readonly string[]): Promise<void> => {
    const entries = await readdir(join(root, ...prefix, ...parts), { withFileTypes: true }).catch(
      () => [],
    )
    for (const entry of entries) {
      const next = [...parts, entry.name]
      if (entry.isDirectory()) await walk(next)
      else if (entry.isFile()) {
        const read = await readTranscript(root, [...prefix, ...next])
        if (typeof read !== 'string') found.set(next.join('/'), read.bytes)
      }
    }
  }
  await walk([])
  return found
}

// 名前でパスを辿り直すと、確かめた後の差し替えでリンクの先を操作させられる。操作は、リンクを拒んで開いた親の fd を基点にする。
const libc = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', {
  unlinkat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
  mkdirat: { args: [FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
}).symbols
const cstring = (name: string) => Buffer.from(`${name}\0`)

const openDir = (root: string, parts: readonly string[]) =>
  parts.length === 0
    ? open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    : openWithoutLinks(root, parts, O_RDONLY | O_DIRECTORY)

const inDir = async <A>(root: string, parts: readonly string[], act: (fd: number) => A) => {
  const dir = await openDir(root, parts)
  try {
    return act(dir.fd)
  } finally {
    await dir.close()
  }
}

const ensureRealDirs = async (root: string, parts: readonly string[]) => {
  for (const [i, part] of parts.entries()) {
    // 既にあれば失敗するが、あるものが本物のディレクトリかは、次の開き方が確かめる。
    await inDir(root, parts.slice(0, i), (fd) => libc.mkdirat(fd, cstring(part), 0o755))
    await (await openDir(root, parts.slice(0, i + 1))).close()
  }
}

const writeFileWithoutLinks = async (place: Place, relative: string, bytes: Buffer) => {
  const parts = [...place.prefix, ...relative.split('/')]
  await mkdir(place.root, { recursive: true })
  await ensureRealDirs(place.root, parts.slice(0, -1))
  const { O_CREAT, O_NONBLOCK, O_WRONLY } = constants
  const handle = await openWithoutLinks(place.root, parts, O_WRONLY | O_CREAT | O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${relative} is not a regular file`)
    await handle.truncate(0)
    await handle.write(bytes, 0, bytes.length, 0)
  } finally {
    await handle.close()
  }
}

// 最後の名前がリンクなら、リンクそのものが消えるだけで、先には触れない。
export const removeWithoutLinks = async (place: Place, relative: string) => {
  const parts = [...place.prefix, ...relative.split('/')]
  const failed = await inDir(
    place.root,
    parts.slice(0, -1),
    (fd) => libc.unlinkat(fd, cstring(parts.at(-1)!), 0) !== 0,
  )
  if (failed) throw new Error(`could not remove ${relative}`)
}

const writeSnapshot = async (place: Place, snapshot: Snapshot) => {
  await mkdir(join(place.root, ...place.prefix), { recursive: true })
  for (const [path, bytes] of snapshot) await writeFileWithoutLinks(place, path, bytes)
}

const stamp = (now: number) => new Date(now).toISOString().replaceAll(/[-:.]/g, '')

export const listBackups = async (agentDir: string) =>
  (await readdir(backupsDir(agentDir)).catch(() => [])).toSorted((a, b) => a.localeCompare(b))

/** 今の Memory を控え、古い控えを `backupsKept` 回分に刈る。控えの名前（新しいほど後ろに並ぶ）を返す */
export const backupMemory = async (agentDir: string, now: number) => {
  const name = stamp(now)
  await writeSnapshot(
    hostDir(join(backupsDir(agentDir), name)),
    await snapshotOf(liveMemory(agentDir)),
  )
  const names = await listBackups(agentDir)
  for (const old of names.slice(0, Math.max(0, names.length - backupsKept)))
    await rm(join(backupsDir(agentDir), old), { recursive: true, force: true })
  return name
}

/** 控えの中身で Memory を置き換える。戻す前の Memory も控えるので、戻しも戻せる */
export const restoreMemory = async (agentDir: string, name: string, now: number) => {
  if (!(await listBackups(agentDir)).includes(name)) throw new Error(`no backup named ${name}`)
  const backup = await snapshotOf(hostDir(join(backupsDir(agentDir), name)))
  const before = await backupMemory(agentDir, now)
  const place = liveMemory(agentDir)
  const live = await snapshotOf(place)
  for (const path of live.keys()) if (!backup.has(path)) await removeWithoutLinks(place, path)
  for (const [path, bytes] of backup) await writeFileWithoutLinks(place, path, bytes)
  return before
}

/** 控えを、整理のターンが書き換える作業場所（コンテナの `/work`）の `memory/` に写す */
export const copyBackupTo = async (agentDir: string, name: string, workspaceDir: string) =>
  writeSnapshot(memoryIn(workspaceDir), await snapshotOf(hostDir(join(backupsDir(agentDir), name))))

const same = (a: Buffer | undefined, b: Buffer | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.equals(b))

// 行で 3 方向に合わせる。重なった・失敗したときは undefined。
const mergeLines = async (mine: Buffer, base: Buffer, theirs: Buffer) => {
  const dir = await mkdtemp(join(tmpdir(), 'kurumi-merge-'))
  try {
    const files = [mine, base, theirs].map((bytes, i) => [join(dir, String(i)), bytes] as const)
    for (const [path, bytes] of files) await Bun.write(path, bytes)
    const { stdout } = await execFileAsync(
      'git',
      ['merge-file', '-p', ...files.map(([path]) => path)],
      { encoding: 'buffer', maxBuffer: 1 << 28 },
    )
    return stdout
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export type MergeResult = { readonly conflicts: readonly string[] }

/**
 * 控え（base）を基点に、ファイルごとに 3 方向で合わせる。
 * 通常のターンだけが変えたファイルはそのまま、整理だけが変えたファイルは整理の結果にする。
 * 両方が変えたファイルは行で合わせ、重なったり失敗したりしたら通常のターンの変更を残して conflicts に入れる。
 */
export const mergeMemory = async (
  agentDir: string,
  backupName: string,
  consolidatedWorkspaceDir: string,
): Promise<MergeResult> => {
  const live = liveMemory(agentDir)
  const base = await snapshotOf(hostDir(join(backupsDir(agentDir), backupName)))
  const theirs = await snapshotOf(memoryIn(consolidatedWorkspaceDir))
  const mine = await snapshotOf(live)
  const conflicts: string[] = []
  for (const path of new Set([...base.keys(), ...theirs.keys()])) {
    const [b, t, m] = [base.get(path), theirs.get(path), mine.get(path)]
    if (same(t, b) || same(m, t)) continue
    try {
      if (same(m, b)) {
        if (t === undefined) await removeWithoutLinks(live, path)
        else await writeFileWithoutLinks(live, path, t)
        continue
      }
      // 片方が消えているときは、行では合わせず、通常のターンの側を残す。
      const merged = m && b && t ? await mergeLines(m, b, t) : undefined
      if (merged === undefined) conflicts.push(path)
      else await writeFileWithoutLinks(live, path, merged)
    } catch {
      conflicts.push(path)
    }
  }
  return { conflicts }
}
