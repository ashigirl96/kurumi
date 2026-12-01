import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { openWithoutLinks, readTranscript } from './transcript.ts'

const execFileAsync = promisify(execFile)

/** 控えを残す回数 */
export const backupsKept = 14

export const memoryDir = (agentDir: string) => join(agentDir, 'work', 'memory')
// コンテナが mount する場所（work・home・sessions・config）の外なので、エージェントは届かない。
export const backupsDir = (agentDir: string) => join(agentDir, 'memory-backups')

type Snapshot = Map<string, Buffer>

// Memory はエージェントが書けるので、リンクも FIFO もたどらず、ふつうのファイルだけを数える。
const snapshotOf = async (root: string): Promise<Snapshot> => {
  const found: Snapshot = new Map()
  const walk = async (parts: readonly string[]): Promise<void> => {
    const entries = await readdir(join(root, ...parts), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const next = [...parts, entry.name]
      if (entry.isDirectory()) await walk(next)
      else if (entry.isFile()) {
        const read = await readTranscript(root, next)
        if (typeof read !== 'string') found.set(next.join('/'), read.bytes)
      }
    }
  }
  await walk([])
  return found
}

// 親の途中にリンクがあれば、その先へ書かないよう拒む。
const ensureRealDirs = async (root: string, parts: readonly string[]) => {
  let dir = root
  for (const part of parts) {
    dir = join(dir, part)
    const stat = await lstat(dir).catch(() => undefined)
    if (stat === undefined) await mkdir(dir)
    else if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`)
  }
}

const writeFileWithoutLinks = async (root: string, relative: string, bytes: Buffer) => {
  const parts = relative.split('/')
  await mkdir(root, { recursive: true })
  await ensureRealDirs(root, parts.slice(0, -1))
  const { O_CREAT, O_NONBLOCK, O_WRONLY } = constants
  const handle = await openWithoutLinks(root, parts, O_WRONLY | O_CREAT | O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${relative} is not a regular file`)
    await handle.truncate(0)
    await handle.write(bytes, 0, bytes.length, 0)
  } finally {
    await handle.close()
  }
}

const removeWithoutLinks = async (root: string, relative: string) => {
  const parts = relative.split('/')
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    if (!(await lstat(dir)).isDirectory()) throw new Error(`${dir} is not a directory`)
  }
  await unlink(join(dir, parts.at(-1)!))
}

const writeSnapshot = async (root: string, snapshot: Snapshot) => {
  await mkdir(root, { recursive: true })
  for (const [path, bytes] of snapshot) await writeFileWithoutLinks(root, path, bytes)
}

const stamp = (now: number) => new Date(now).toISOString().replaceAll(/[-:.]/g, '')

export const listBackups = async (agentDir: string) =>
  (await readdir(backupsDir(agentDir)).catch(() => [])).toSorted((a, b) => a.localeCompare(b))

/** 今の Memory を控え、古い控えを `backupsKept` 回分に刈る。控えの名前（新しいほど後ろに並ぶ）を返す */
export const backupMemory = async (agentDir: string, now: number) => {
  const name = stamp(now)
  await writeSnapshot(join(backupsDir(agentDir), name), await snapshotOf(memoryDir(agentDir)))
  const names = await listBackups(agentDir)
  for (const old of names.slice(0, Math.max(0, names.length - backupsKept)))
    await rm(join(backupsDir(agentDir), old), { recursive: true, force: true })
  return name
}

/** 控えの中身で Memory を置き換える。戻す前の Memory も控えるので、戻しも戻せる */
export const restoreMemory = async (agentDir: string, name: string, now: number) => {
  if (!(await listBackups(agentDir)).includes(name)) throw new Error(`no backup named ${name}`)
  const backup = await snapshotOf(join(backupsDir(agentDir), name))
  const before = await backupMemory(agentDir, now)
  const live = await snapshotOf(memoryDir(agentDir))
  for (const path of live.keys())
    if (!backup.has(path)) await removeWithoutLinks(memoryDir(agentDir), path)
  for (const [path, bytes] of backup) await writeFileWithoutLinks(memoryDir(agentDir), path, bytes)
  return before
}

/** 控えを、整理のターンが書き換える作業場所に写す */
export const copyBackupTo = async (agentDir: string, name: string, to: string) =>
  writeSnapshot(to, await snapshotOf(join(backupsDir(agentDir), name)))

export const readMemory = snapshotOf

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
  consolidatedDir: string,
): Promise<MergeResult> => {
  const live = memoryDir(agentDir)
  const base = await snapshotOf(join(backupsDir(agentDir), backupName))
  const theirs = await snapshotOf(consolidatedDir)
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
