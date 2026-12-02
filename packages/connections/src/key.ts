import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const shape = /^[0-9a-f]{64}$/

export class KeyFileMalformed extends Error {}

/** 無ければ undefined。形が違えば KeyFileMalformed */
export const readKey = (path: string): Buffer | undefined => {
  let text: string
  try {
    text = readFileSync(path, 'utf8').trim()
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return undefined
    throw e
  }
  if (!shape.test(text)) throw new KeyFileMalformed(`${path} is not a 32-byte hex key`)
  return Buffer.from(text, 'hex')
}

/** 先に作られていたら、それを読む。上書きしない */
export const createKey = (path: string): Buffer => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  // 書き終えたものだけを現れさせる。path に直接 wx で作ると、読む側が空のファイルを見る。
  writeFileSync(temp, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
  try {
    linkSync(temp, path)
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  } finally {
    rmSync(temp, { force: true })
  }
  const key = readKey(path)
  if (!key) throw new Error(`${path} vanished right after it was created`)
  return key
}
