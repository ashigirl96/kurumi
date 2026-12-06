import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { plistOf } from './plist.ts'

test('Zsh の補完を定義から作り、PATH に置くコマンドの名前に当てる', async () => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), '--completions', 'zsh'], {
    stdout: 'pipe',
  })
  const out = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  expect(out).toStartWith('#compdef kurumi-launchd')
  for (const op of ['install', 'uninstall', 'status', 'start', 'stop', 'restart', 'logs'])
    expect(out).toContain(`'${op}:`)
  expect(out).toContain(':host or web:(host web)')
})

test('plist の値の & と < を XML の文字参照にする', () => {
  const plist = plistOf({
    label: 'dev.kurumi.host',
    program: ['/a&b/bun', '/x<y/main.ts'],
    cwd: '/a&b',
    env: { PATH: '/usr/bin' },
    log: '/l.log',
  })
  expect(plist).toContain('<string>/a&amp;b/bun</string><string>/x&lt;y/main.ts</string>')
  expect(plist).not.toContain('/a&b')
})
