import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { imageTag } from './image-tag.ts'

const tagOf = (write: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-context-'))
  try {
    writeFileSync(join(dir, '.dockerignore'), 'README.md\nnode_modules\n')
    write(dir)
    return imageTag('kurumi-test', dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const nested = (content: string) => (dir: string) => {
  mkdirSync(join(dir, 'opt/kurumi'), { recursive: true })
  writeFileSync(join(dir, 'opt/kurumi/a.sh'), content)
}

test('入れ子のディレクトリのファイルも、中身が変わるとタグが変わる', () => {
  expect(tagOf(nested('a'))).toMatch(/^kurumi-test:[0-9a-f]{12}$/)
  expect(tagOf(nested('a'))).toBe(tagOf(nested('a')))
  expect(tagOf(nested('a'))).not.toBe(tagOf(nested('b')))
})

test('.dockerignore が外すファイルとディレクトリは、タグに入れない', () => {
  const base = tagOf((dir) => writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n'))
  expect(
    tagOf((dir) => {
      writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
      writeFileSync(join(dir, 'README.md'), 'docs')
      mkdirSync(join(dir, 'node_modules/x'), { recursive: true })
      writeFileSync(join(dir, 'node_modules/x/y.js'), '')
    }),
  ).toBe(base)
})
