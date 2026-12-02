import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { harness, tokens } from './cli-harness.ts'
import { type Sources, complete, zshScript } from './completion.ts'
import { detectOrigin } from './home.ts'

const sources: Sources = {
  instances: ['dev', 'prod'],
  connections: ['github', 'internal-api'],
  credentials: [
    { name: 'claude', kind: 'model' },
    { name: 'gh', kind: 'github' },
    { name: 'app', kind: 'slack' },
  ],
}
const at = (line: string) => complete(line.split(' '), sources)

describe('complete', () => {
  test('groups, then sub-words', () => {
    expect(at('')).toEqual(
      expect.arrayContaining(['credential', 'instance', 'agent', 'slack', 'completion', 'migrate']),
    )
    expect(at('in')).toEqual(['instance'])
    expect(at('instance ')).toEqual(['create', 'list', 'show', 'remove', 'set'])
    expect(at('slack c')).toEqual(['create-app'])
  })

  test('hidden rows are never offered', () => {
    expect(at('')).not.toContain('__complete')
    expect(at('__')).toEqual([])
  })

  test('flags that are not used yet', () => {
    expect(at('credential add x --')).toEqual(['--kind', '--expires'])
    expect(at('credential add x --kind model --')).toEqual(['--expires'])
    expect(at('image prepare --r')).toEqual(['--rebuild'])
    expect(at('image prepare --rebuild --')).toEqual([])
  })

  test('choice values after --kind', () => {
    expect(at('credential add x --kind ')).toEqual(['model', 'github', 'slack'])
    expect(at('credential add x --kind s')).toEqual(['slack'])
  })

  test('instance names at instance positions', () => {
    expect(at('instance show ')).toEqual(['dev', 'prod'])
    expect(at('instance show p')).toEqual(['prod'])
    expect(at('instance create x --from ')).toEqual(['dev', 'prod'])
    expect(at('agent set ')).toEqual(['dev', 'prod'])
  })

  test('credentials are filtered by the kind the position wants', () => {
    expect(at('agent set dev --model-credential ')).toEqual(['claude'])
    expect(at('agent set dev --github-credential ')).toEqual(['gh'])
    expect(at('agent set dev --slack-credential ')).toEqual(['app'])
    expect(at('credential remove ')).toEqual(['claude', 'gh', 'app'])
    expect(at('credential replace ')).toEqual(['claude', 'gh', 'app'])
  })

  test('nothing where a new name or free text goes', () => {
    expect(at('instance create ')).toEqual([])
    expect(at('credential add ')).toEqual([])
    expect(at('agent set dev --model ')).toEqual([])
    expect(at('credential add x --expires ')).toEqual([])
  })

  test('nothing once the positional is filled', () => {
    expect(at('instance show dev ')).toEqual([])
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

  test('prints instance and credential names without taking a lock', async () => {
    const over = { origin: detectOrigin(root), homeOverride: h.home }
    await h.run(['instance', 'create', 'dev'], [], over)
    await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model], over)
    await h.run(['credential', 'add', 'app', '--kind', 'slack'], [tokens.app, tokens.bot], over)
    rmSync(join(h.home, 'update.lock'), { force: true })
    expect(await run('instance', 'show', '')).toEqual({ code: 0, lines: ['dev'] })
    expect((await run('agent', 'set', 'dev', '--slack-credential', '')).lines).toEqual(['app'])
    expect((await run('credential', 'remove', '')).lines).toEqual(['claude', 'app'])
    expect(existsSync(join(h.home, 'update.lock'))).toBe(false)
    expect(existsSync(join(h.home, 'instances/dev/host.lock'))).toBe(false)
  })

  test('still completes commands when there is no home', async () => {
    expect(await run('instance', 's')).toEqual({ code: 0, lines: ['show', 'set'] })
    expect(await run('instance', 'show', '')).toEqual({ code: 0, lines: [] })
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
words=(kurumi credential add x --kind s); CURRENT=6; _kurumi
words=(kurumi instance show ''); CURRENT=4; _kurumi
words=(kurumi in); CURRENT=2; _kurumi
`
    const child = Bun.spawn(['zsh', '-f', '-c', driver], {
      env: { ...process.env, KURUMI_HOME: join(dir, 'none'), KURUMI_USER_HOME: dir },
      stdout: 'pipe',
    })
    expect(await new Response(child.stdout).text()).toBe('slack\ninstance\n')
  })
})
