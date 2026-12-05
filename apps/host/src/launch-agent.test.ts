import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { placesOf } from '@kurumi/home/home'

import { harness } from './cli-harness.ts'
import { hostLabel, plistOf } from './launch-agent.ts'

let h: ReturnType<typeof harness>
afterEach(() => h.cleanup())

const domain = `gui/${process.getuid!()}`
const label = () => hostLabel(JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).id)
const plist = () => join(h.places.launchAgents, `${label()}.plist`)

describe('launch-agent install', () => {
  test('a worktree is refused: nothing written, launchctl not called', async () => {
    h = harness('worktree')
    await h.run(['migrate'])
    const r = await h.run(['launch-agent', 'install'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('release')
    expect(existsSync(h.places.launchAgents)).toBe(false)
    expect(h.calls).toEqual([])
  })

  test('a release gets a plist that runs current with --no-env-file, then lint, bootout, bootstrap in order', async () => {
    h = harness('release')
    await h.createDb()
    const r = await h.run(['launch-agent', 'install'])
    expect(r.code).toBe(0)

    const text = readFileSync(plist(), 'utf8')
    const { current, userHome } = h.places
    expect(text).toContain(
      [
        `<string>${current}/bun</string>`,
        '<string>--no-env-file</string>',
        `<string>${current}/apps/host/src/main.ts</string>`,
        '</array>',
      ].join(''),
    )
    expect(text).toContain(`<key>KURUMI_USER_HOME</key><string>${userHome}</string>`)
    expect(text).toContain('<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')
    expect(text).toContain(join(h.home, 'logs/host.log'))
    expect(text).not.toContain('KURUMI_SLACK_API_BASE')

    expect(h.calls.map((c) => c.cmd.slice(0, 3))).toEqual([
      ['plutil', '-lint', `${plist()}.tmp`],
      ['launchctl', 'bootout', `${domain}/${label()}`],
      ['launchctl', 'bootstrap', domain],
    ])
    expect(h.calls[2]!.cmd[3]).toBe(plist())
    expect(existsSync(`${plist()}.tmp`)).toBe(false)
  })

  test('a home other than the production home is refused: nothing written, launchctl not called', async () => {
    h = harness('release')
    const other = join(h.dir, 'other-home')
    for (const sub of ['install', 'remove']) {
      const r = await h.run(['launch-agent', sub], [], { homeOverride: other })
      expect(r.code).toBe(1)
      expect(r.err).toContain(h.places.productionHome)
    }
    expect(existsSync(h.places.launchAgents)).toBe(false)
    expect(h.calls).toEqual([])
  })

  test('a failing lint leaves the old plist and does not touch launchctl', async () => {
    h = harness('release', ({ cmd }) => (cmd[0] === 'plutil' ? { code: 1 } : undefined))
    await h.createDb()
    const r = await h.run(['launch-agent', 'install'])
    expect(r.code).toBe(1)
    expect(existsSync(plist())).toBe(false)
    expect(existsSync(`${plist()}.tmp`)).toBe(false)
    expect(h.calls.map((c) => c.cmd[0])).toEqual(['plutil'])
  })

  test('a home without a DB is refused', async () => {
    h = harness('release')
    expect((await h.run(['launch-agent', 'install'])).code).toBe(1)
    expect(h.calls).toEqual([])
    expect(existsSync(h.places.launchAgents)).toBe(false)
  })
})

describe('launch-agent remove', () => {
  test('boots out, then deletes the plist', async () => {
    h = harness('release')
    await h.createDb()
    await h.run(['launch-agent', 'install'])
    h.calls.length = 0
    const r = await h.run(['launch-agent', 'remove'])
    expect(r.code).toBe(0)
    expect(h.calls.map((c) => c.cmd)).toEqual([['launchctl', 'bootout', `${domain}/${label()}`]])
    expect(existsSync(plist())).toBe(false)
  })

  test('a worktree is refused without launchctl', async () => {
    h = harness('worktree')
    expect((await h.run(['launch-agent', 'remove'])).code).toBe(1)
    expect(h.calls).toEqual([])
  })
})

describe('plist', () => {
  const places = placesOf('/user')
  test('escapes XML and sets the Slack API base only when given', () => {
    const base = { places, home: '/h&<home>', label: 'dev.kurumi.host.abc' }
    const without = plistOf({ ...base, slackApiBase: undefined })
    expect(without).toContain('/h&amp;&lt;home&gt;/logs/host.log')
    expect(without).not.toContain('KURUMI_SLACK_API_BASE')
    expect(plistOf({ ...base, slackApiBase: 'http://127.0.0.1:1/api?a=1&b=2' })).toContain(
      '<key>KURUMI_SLACK_API_BASE</key><string>http://127.0.0.1:1/api?a=1&amp;b=2</string>',
    )
  })

  test.skipIf(process.platform !== 'darwin')('passes the real plutil -lint', async () => {
    h = harness('release')
    const file = join(h.dir, 'x.plist')
    await Bun.write(
      file,
      plistOf({
        places,
        home: '/h&<home>',
        label: 'dev.kurumi.host.abc',
        slackApiBase: 'http://a/?x=1&y=2',
      }),
    )
    expect(await Bun.spawn(['plutil', '-lint', file]).exited).toBe(0)
  })
})
