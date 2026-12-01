import { constants } from 'node:fs'
import { mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const maxTranscriptBytes = 64 * 1024 * 1024

const uuidsIn = (text: string) => {
  const uuids = new Set<string>()
  for (const line of text.split('\n')) {
    try {
      const row: unknown = JSON.parse(line)
      if (typeof row === 'object' && row !== null && 'uuid' in row && typeof row.uuid === 'string')
        uuids.add(row.uuid)
    } catch {}
  }
  return uuids
}

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants
// fs.constants に無いので macOS の値を書く。
const O_NOFOLLOW_ANY = 0x20000000

// 確かめた後の差し替えでほかの場所を読まされないよう、開くのと確かめるのを 1 回の open にする。
export const openWithoutLinks = async (root: string, parts: readonly string[], flags: number) => {
  if (process.platform === 'darwin')
    return open(join(await realpath(root), ...parts), flags | O_NOFOLLOW_ANY)
  // Linux には O_NOFOLLOW_ANY が無いので、1 段ずつ O_NOFOLLOW で開く。
  let dir = await open(root, O_RDONLY | O_DIRECTORY)
  try {
    for (const part of parts.slice(0, -1)) {
      const next = await open(
        `/proc/self/fd/${dir.fd}/${part}`,
        O_RDONLY | O_DIRECTORY | O_NOFOLLOW,
      )
      await dir.close()
      dir = next
    }
    return await open(`/proc/self/fd/${dir.fd}/${parts.at(-1)}`, flags | O_NOFOLLOW)
  } finally {
    await dir.close()
  }
}

// 会話記録はコンテナの中でエージェントが書けるので、リンクも FIFO もたどらず、大きさも抑える。
export const readTranscript = async (configDir: string, parts: readonly string[]) => {
  const handle = await openWithoutLinks(configDir, parts, O_RDONLY | O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? 'missing' : error.code === 'ENOTDIR' ? 'notDir' : 'refused',
  )
  if (typeof handle === 'string') return handle
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxTranscriptBytes) return 'refused'
    const buffer = Buffer.alloc(stat.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return { bytes: buffer.subarray(0, bytesRead) }
  } catch {
    return 'refused'
  } finally {
    await handle.close()
  }
}

export const transcriptHolds = async (
  configDir: string,
  claudeSessionId: string,
  required: readonly string[],
): Promise<'holds' | 'missing' | 'broken'> => {
  const dirs = await readdir(join(configDir, 'projects')).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? [] : undefined,
  )
  if (dirs === undefined) return 'broken'
  let absent: 'missing' | 'broken' = 'missing'
  for (const dir of dirs) {
    const found = await readTranscript(configDir, ['projects', dir, `${claudeSessionId}.jsonl`])
    if (found === 'missing') continue
    // Linux の O_NOFOLLOW はリンクのディレクトリにも ENOTDIR を返すので、無いとは数えない。
    if (found === 'notDir') absent = 'broken'
    else if (found === 'refused') return 'broken'
    else {
      const uuids = uuidsIn(found.bytes.toString('utf8'))
      return required.every((uuid) => uuids.has(uuid)) ? 'holds' : 'broken'
    }
  }
  return absent
}

const cutAt = (text: string, uuid: string) => {
  const lines = text.split('\n')
  const index = lines.findIndex((line) => uuidsIn(line).has(uuid))
  return index < 0 ? undefined : `${lines.slice(0, index + 1).join('\n')}\n`
}

/** 親の会話記録を、分岐点の行までで切って子の置き場所に写す。親は読むだけで変えない。分岐点が無い・読めないときは false */
export const copyTranscriptUpTo = async (
  fromConfigDir: string,
  claudeSessionId: string,
  uuid: string,
  toConfigDir: string,
) => {
  const dirs = await readdir(join(fromConfigDir, 'projects')).catch(() => [])
  for (const dir of dirs) {
    const found = await readTranscript(fromConfigDir, ['projects', dir, `${claudeSessionId}.jsonl`])
    if (typeof found === 'string') continue
    const cut = cutAt(found.bytes.toString('utf8'), uuid)
    if (cut === undefined) return false
    await mkdir(join(toConfigDir, 'projects', dir), { recursive: true })
    await writeFile(join(toConfigDir, 'projects', dir, `${claudeSessionId}.jsonl`), cut, {
      flag: 'wx',
    })
    return true
  }
  return false
}
