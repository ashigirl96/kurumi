import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { completeLines } from './testing.ts'

test('completeLines は、書きかけの最後の行を、書き終わるまで待ってから返す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-lines-'))
  const path = join(dir, 'received.jsonl')
  try {
    writeFileSync(path, '{"a":1}\n{"b"')
    const writer = Bun.spawn(['sh', '-c', `sleep 0.3; printf ':2}\\n' >> '${path}'`])
    expect(completeLines(path).map((line) => JSON.parse(line))).toEqual([{ a: 1 }, { b: 2 }])
    await writer.exited
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
