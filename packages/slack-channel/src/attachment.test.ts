import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AttachmentUnavailable } from '@kurumi/agent-runtime/attachments'
import { Effect } from 'effect'

import { isSlackFileUrl, makeSlackFetchAttachment } from './attachment.ts'
import { type FakeSlack, fakeSlack } from './testing.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const setup = () => {
  const slack = fakeSlack()
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-attachment-'))
  cleanups.push(() => {
    slack.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const fetchFile = (
    allow: (slack: FakeSlack) => (url: URL) => boolean = (s) => (url) => url.origin === s.origin,
  ) =>
    makeSlackFetchAttachment({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
      allowUrl: allow(slack),
    })
  const dest = join(dir, 'out')
  const fetchWith = (ref: string, maxBytes = 1000, fetcher = fetchFile(), type = 'text/plain') =>
    Effect.runPromise(
      Effect.flip(fetcher({ name: 'n', type, ref }, dest, maxBytes)).pipe(Effect.option),
    )
  return { slack, dir, dest, fetchFile, fetchWith }
}

describe('Slack の添付ファイルの取り込み', () => {
  test('files.info で取り直した URL から、ボットのトークンで中身を書く', async () => {
    const { slack, dest, fetchFile } = setup()
    slack.files.set('F1', { name: 'a.txt', mimetype: 'text/plain', content: 'こんにちは' })
    await Effect.runPromise(
      fetchFile()({ name: 'a.txt', type: 'text/plain', ref: 'F1' }, dest, 1000),
    )
    expect(readFileSync(dest, 'utf8')).toBe('こんにちは')
    expect(slack.downloads).toEqual([{ id: 'F1', token: 'xoxb-test' }])
  })

  test('トークンを付けてよいのは https の files.slack.com だけで、ほかの先への転送は止めてトークンを送らない', async () => {
    expect(isSlackFileUrl(new URL('https://files.slack.com/files-pri/T-F/download/a'))).toBe(true)
    for (const bad of [
      'http://files.slack.com/a',
      'https://files.slack.com.example.com/a',
      'https://example.com/files.slack.com',
      'https://sub.files.slack.com/a',
    ])
      expect(isSlackFileUrl(new URL(bad))).toBe(false)

    const { slack, dest, fetchWith } = setup()
    const other = fakeSlack()
    cleanups.push(() => other.stop())
    other.files.set('F2', { name: 'a', mimetype: 'text/plain', content: 'x' })
    slack.files.set('F2', { name: 'a', mimetype: 'text/plain', content: 'x' })
    slack.fileRedirects.set('F2', `${other.origin}/files-pri/F2/download`)
    const failure = await fetchWith('F2')
    expect(failure._tag).toBe('Some')
    expect(failure._tag === 'Some' && failure.value).toBeInstanceOf(AttachmentUnavailable)
    expect(other.downloads).toEqual([])
    expect(readdirSync(join(dest, '..')).includes('out')).toBe(false)
  })

  test('許された先への転送は追う', async () => {
    const { slack, dest, fetchFile } = setup()
    slack.files.set('F3', { name: 'a', mimetype: 'text/plain', content: 'moved' })
    slack.fileRedirects.set('F3', `${slack.origin}/files-pri/F3b/download`)
    slack.files.set('F3b', { name: 'a', mimetype: 'text/plain', content: 'moved' })
    await Effect.runPromise(fetchFile()({ name: 'a', type: 'text/plain', ref: 'F3' }, dest, 1000))
    expect(readFileSync(dest, 'utf8')).toBe('moved')
  })

  test('上限を超えるファイルは、書きかけを残さず AttachmentUnavailable になる', async () => {
    const { slack, dest, fetchWith } = setup()
    slack.files.set('F4', { name: 'big', mimetype: 'text/plain', content: 'x'.repeat(50) })
    const failure = await fetchWith('F4', 10)
    expect(failure._tag === 'Some' && failure.value).toBeInstanceOf(AttachmentUnavailable)
    expect(readdirSync(join(dest, '..')).includes('out')).toBe(false)
  })

  test('見つからないファイルは理由つきで取れない', async () => {
    const { fetchWith } = setup()
    const failure = await fetchWith('FNONE')
    expect(failure._tag === 'Some' && failure.value).toMatchObject({
      _tag: 'AttachmentUnavailable',
      reason: expect.stringContaining('見つかりません'),
    })
  })
})
