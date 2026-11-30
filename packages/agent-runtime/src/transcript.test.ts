import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { transcriptHolds } from './transcript.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const line = (uuid: string) => `${JSON.stringify({ uuid })}\n`

// 差し替えは照合と別のプロセスが繰り返す。ファイルは rename で、リンクと 1 度に入れ替える。
const swaps = {
  会話記録のファイル: `
    const file = 'projects/-work/s.jsonl'
    for (;;) {
      fs.symlinkSync(process.env.OUT + '/s.jsonl', 'link')
      fs.renameSync(file, 'hold')
      fs.renameSync('link', file)
      fs.renameSync('hold', file)
    }`,
  'projects の下のディレクトリ': `
    for (;;) {
      fs.renameSync('projects/-work', 'hold')
      fs.symlinkSync(process.env.OUT, 'projects/-work')
      fs.unlinkSync('projects/-work')
      fs.renameSync('hold', 'projects/-work')
    }`,
}

test.each(Object.entries(swaps))(
  '%sを照合の最中に差し替え続けても、差し替えた先の会話記録を読まない',
  async (_, script) => {
    const root = mkdtempSync(join(tmpdir(), 'kurumi-transcript-'))
    roots.push(root)
    const configDir = join(root, 'cfg')
    const outside = join(root, 'outside')
    mkdirSync(join(configDir, 'projects', '-work'), { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(configDir, 'projects', '-work', 's.jsonl'), line('inside'))
    writeFileSync(join(outside, 's.jsonl'), line('outside'))

    const swapper = Bun.spawn([process.execPath, '-e', `const fs = require('node:fs');${script}`], {
      cwd: configDir,
      env: { ...process.env, OUT: outside },
    })
    try {
      const inside = { held: 0, missed: 0 }
      // 確かめてから読む作りなら、並べて 1.5 秒ほど回すと外の会話記録を読む。
      const deadline = performance.now() + 1500
      while (performance.now() < deadline) {
        const [held, ...outsideHeld] = await Promise.all([
          transcriptHolds(configDir, 's', ['inside']),
          ...Array.from({ length: 8 }, () => transcriptHolds(configDir, 's', ['outside'])),
        ])
        expect(outsideHeld).not.toContain(true)
        if (held) inside.held++
        else inside.missed++
      }
      // 両方が出れば、照合が差し替えの最中と合間の両方に当たっている。
      expect(inside.held).toBeGreaterThan(0)
      expect(inside.missed).toBeGreaterThan(0)
    } finally {
      swapper.kill()
      await swapper.exited
    }
  },
)
