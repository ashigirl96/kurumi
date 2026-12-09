import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureCa, issueLeaf } from './ca.ts'

const keyMode = (dir: string) => statSync(join(dir, 'ca.key')).mode & 0o777

const inTmpDir = async (use: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-ca-test-'))
  try {
    await use(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('CA の鍵は 0600 で書く', async () => {
  await inTmpDir(async (dir) => {
    await ensureCa(dir)
    expect(keyMode(dir)).toBe(0o600)
  })
})

test('証明書だけが無く鍵が緩い権限で残っていたら、鍵を 0600 に締める', async () => {
  await inTmpDir(async (dir) => {
    writeFileSync(join(dir, 'ca.key'), 'stale')
    chmodSync(join(dir, 'ca.key'), 0o644)
    await ensureCa(dir)
    expect(keyMode(dir)).toBe(0o600)
  })
})

test('CA と leaf を作る一時ファイルは渡した置き場に作って消し、OS の一時ディレクトリには置かない', async () => {
  await inTmpDir(async (dir) => {
    const root = join(dir, 'tmp')
    // root でも書けないよう、無い場所を指す
    const osTmp = join(dir, 'missing')
    const saved = process.env.TMPDIR
    process.env.TMPDIR = osTmp
    try {
      const ca = await ensureCa(join(dir, 'ca'), root)
      await issueLeaf(ca, ['example.com'], root)
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
    expect(readdirSync(root)).toEqual([])
    expect(existsSync(osTmp)).toBe(false)
  })
})
