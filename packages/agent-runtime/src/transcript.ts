import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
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
// fs.constants に無いので macOS の値を書く。途中のどのリンクでも ELOOP にする。
const O_NOFOLLOW_ANY = 0x20000000

// 開くのと確かめるのが 1 回の open なので、確かめた後の差し替えでほかの場所を読まされない。
// Linux には O_NOFOLLOW_ANY が無いので、/proc の fd から 1 段ずつ O_NOFOLLOW で開く。
const openWithoutLinks = async (root: string, parts: readonly string[], flags: number) => {
  if (process.platform === 'darwin')
    return open(join(await realpath(root), ...parts), flags | O_NOFOLLOW_ANY)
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
const uuidsInTranscript = async (configDir: string, parts: readonly string[]) => {
  const handle = await openWithoutLinks(configDir, parts, O_RDONLY | O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'refused',
  )
  if (typeof handle === 'string') return handle
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxTranscriptBytes) return 'refused'
    const buffer = Buffer.alloc(stat.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return uuidsIn(buffer.subarray(0, bytesRead).toString('utf8'))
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
) => {
  const dirs = await readdir(join(configDir, 'projects')).catch(() => [])
  for (const dir of dirs) {
    const found = await uuidsInTranscript(configDir, ['projects', dir, `${claudeSessionId}.jsonl`])
    if (found === 'missing') continue
    if (found === 'refused') return false
    return required.every((uuid) => found.has(uuid))
  }
  return false
}
