import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { ConnectorRef } from '@kurumi/connections/model'
import { z } from 'zod'

const Pin = z.strictObject({
  kind: z.enum(['path', 'registry']),
  /** path なら絶対の path */
  source: z.string(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
})
export type Pin = z.infer<typeof Pin>
export type Source = Pick<Pin, 'kind' | 'source'>

export const connectorDir = (home: string, name: string) => join(home, 'connectors', name)
const pinPath = (home: string, name: string) => join(connectorDir(home, name), 'pin.json')
export const treeDir = (home: string, name: string, digest: string) =>
  join(connectorDir(home, name), digest)

export const readPin = (home: string, name: string): Pin | undefined => {
  try {
    return Pin.parse(JSON.parse(readFileSync(pinPath(home, name), 'utf8')))
  } catch {
    return undefined
  }
}

/** 木の全体（依存を含む全部のファイル・リンク・実行ビット）の要約値。順序と場所に依らない */
export const treeDigest = (root: string): string => {
  const hash = createHash('sha256')
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(root, rel)).toSorted()) {
      const path = join(rel, entry)
      const stat = lstatSync(join(root, path))
      if (stat.isSymbolicLink()) hash.update(`l\0${path}\0${readlinkSync(join(root, path))}\0`)
      else if (stat.isDirectory()) {
        hash.update(`d\0${path}\0`)
        walk(path)
      } else if (stat.isFile())
        hash.update(`f\0${path}\0${stat.mode & 0o111}\0`).update(
          createHash('sha256')
            .update(readFileSync(join(root, path)))
            .digest(),
        )
      else throw new Error(`${path} is not a file, a link or a directory`)
    }
  }
  walk('')
  return hash.digest('hex')
}

/** 固定した木の path。要約値が合わないものは返さずに投げる */
export const pinnedTree = (home: string, ref: ConnectorRef): string | undefined => {
  if (ref.origin !== 'added') return undefined
  const pin = readPin(home, ref.name)
  if (!pin) throw new Error(`connector ${ref.name} is not pinned`)
  const dir = treeDir(home, ref.name, pin.digest)
  if (!existsSync(dir) || treeDigest(dir) !== pin.digest)
    throw new Error(`connector ${ref.name} does not match its pin ${pin.digest.slice(0, 12)}`)
  return dir
}

export type Fetch = (o: { source: string; stage: string; sourceDir?: string }) => Promise<void>

/** 取得の sandbox で木を取り、写しの要約値で固定する。pin はまだ書かない */
export const fetchTree = async (
  home: string,
  name: string,
  { kind, source }: Source,
  fetch: Fetch,
): Promise<{ digest: string; dir: string }> => {
  mkdirSync(connectorDir(home, name), { recursive: true })
  const stage = mkdtempSync(join(connectorDir(home, name), '.stage-'))
  try {
    await fetch({
      source,
      stage,
      ...(kind === 'path' && { sourceDir: source }),
    })
    // 取得の木は取得元と hard link を共有しうるので、写してから要約値を取る
    const copy = mkdtempSync(join(connectorDir(home, name), '.copy-'))
    cpSync(stage, copy, { recursive: true, verbatimSymlinks: true })
    const digest = treeDigest(copy)
    const dir = treeDir(home, name, digest)
    if (existsSync(dir)) rmSync(copy, { recursive: true })
    else renameSync(copy, dir)
    return { digest, dir }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export const writePin = (home: string, name: string, pin: Pin) => {
  const file = pinPath(home, name)
  writeFileSync(`${file}.tmp`, `${JSON.stringify(pin)}\n`)
  renameSync(`${file}.tmp`, file)
  for (const entry of readdirSync(connectorDir(home, name)))
    if (/^[0-9a-f]{64}$/.test(entry) && entry !== pin.digest)
      rmSync(join(connectorDir(home, name), entry), { recursive: true, force: true })
}

export const removeConnectorFiles = (home: string, name: string) =>
  rmSync(connectorDir(home, name), { recursive: true, force: true })
