import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { detectOrigin } from '@kurumi/home/home'

import { harness, tokens } from './cli-harness.ts'
import { type Sources, complete, zshScript } from './completion.ts'

const sources: Sources = {
  connections: ['github', 'internal-api'],
}
const at = (line: string) => complete(line.split(' '), sources)

describe('complete', () => {
  test('groups, then sub-words', () => {
    expect(at('')).toEqual(
      expect.arrayContaining(['connection', 'show', 'agent', 'slack', 'completion', 'migrate']),
    )
    expect(at('sh')).toEqual(['show'])
    expect(at('agent ')).toEqual(['create', 'remove', 'set', 'stop'])
    expect(at('slack c')).toEqual(['config', 'create-app'])
  })

  test('hidden rows are never offered', () => {
    expect(at('')).not.toContain('__complete')
    expect(at('__')).toEqual([])
  })

  test('flags that are not used yet', () => {
    expect(at('connection discard-credentials --')).toEqual(['--yes'])
    expect(at('connection discard-credentials --yes --')).toEqual([])
    expect(at('image prepare --r')).toEqual(['--rebuild'])
    expect(at('image prepare --rebuild --')).toEqual([])
  })

  test('choice values after --from', () => {
    expect(at('connection add x --from ')).toEqual(['anthropic', 'github', 'slack-app'])
    expect(at('connection add x --from s')).toEqual(['slack-app'])
  })

  test('connection names at connection positions', () => {
    expect(at('agent set --slack-app ')).toEqual(['github', 'internal-api'])
    expect(at('connection remove ')).toEqual(['github', 'internal-api'])
    expect(at('connection replace i')).toEqual(['internal-api'])
  })

  test('nothing where a new name or free text goes', () => {
    expect(at('connection add ')).toEqual([])
    expect(at('agent set --model ')).toEqual([])
    expect(at('connection add x --destination ')).toEqual([])
  })

  test('nothing once the positional is filled', () => {
    expect(at('connection remove github ')).toEqual([])
  })
})

describe('real entry', () => {
  let h: ReturnType<typeof harness>
  beforeEach(() => void (h = harness()))
  afterEach(() => h.cleanup())

  const root = resolve(import.meta.dir, '../../..')
  const entry = join(import.meta.dir, 'complete.ts')
  const run = async (...words: string[]) => {
    const child = Bun.spawn(['bun', '--no-env-file', entry, ...words], {
      env: { ...process.env, KURUMI_HOME: h.home, KURUMI_USER_HOME: h.places.userHome },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { code, lines: stdout.split('\n').filter(Boolean) }
  }

  test('prints connection names without taking a lock', async () => {
    const over = { origin: detectOrigin(root), homeOverride: h.home }
    await h.run(['migrate'], [], over)
    await h.run(
      ['connection', 'add', 'claude', '--from', 'anthropic', '--yes'],
      [tokens.model],
      over,
    )
    await h.run(
      ['connection', 'add', 'app', '--from', 'slack-app', '--yes'],
      [tokens.app, tokens.bot],
      over,
    )
    for (const lock of ['update.lock', 'host.lock']) rmSync(join(h.home, lock), { force: true })
    expect((await run('agent', 'set', '--slack-app', '')).lines.toSorted()).toEqual([
      'app',
      'claude',
    ])
    expect((await run('connection', 'remove', '')).lines.toSorted()).toEqual(['app', 'claude'])
    expect(existsSync(join(h.home, 'update.lock'))).toBe(false)
    expect(existsSync(join(h.home, 'host.lock'))).toBe(false)
  })

  test('still completes commands when there is no home', async () => {
    expect((await run('s')).lines.toSorted()).toEqual(['schedule', 'set', 'show', 'slack', 'style'])
    expect(await run('connection', 'remove', '')).toEqual({ code: 0, lines: [] })
  })
})

describe.skipIf(!Bun.which('zsh'))('zsh function', () => {
  test('compadds what __complete prints', async () => {
    const entry = join(import.meta.dir, 'complete.ts')
    const dir = mkdtempSync(join(tmpdir(), 'kurumi-zsh-'))
    const script = join(dir, '_kurumi')
    await Bun.write(script, zshScript)
    const driver = `
kurumi() { shift; bun --no-env-file ${entry} "$@" }
compadd() { shift; print -r -- "$*" }
compdef() { :; }
source ${script}
words=(kurumi connection add x --from s); CURRENT=6; _kurumi
words=(kurumi connection remove ''); CURRENT=4; _kurumi
words=(kurumi mig); CURRENT=2; _kurumi
`
    const child = Bun.spawn(['zsh', '-f', '-c', driver], {
      env: { ...process.env, KURUMI_HOME: join(dir, 'none'), KURUMI_USER_HOME: dir },
      stdout: 'pipe',
    })
    expect(await new Response(child.stdout).text()).toBe('slack-app\nmigrate\n')
    rmSync(dir, { recursive: true, force: true })
  })
})
