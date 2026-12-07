import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { userInstructionsLimits as limits } from '@kurumi/host-api'
import { Effect } from 'effect'

import { makeUserInstructions, type UserInstructions } from './user-instructions.ts'

const run = Effect.runSync
const failure = <A, E>(request: Effect.Effect<A, E>) => run(Effect.flip(request))
let home: string, cfg: string, root: string, api: UserInstructions
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'instructions-'))
  root = join(home, 'instructions')
  cfg = join(home, 'cfg')
  mkdirSync(cfg)
  api = run(makeUserInstructions(home))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const put = (dir: string, path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8')
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const main = 'CLAUDE.md'
const skill = 'skills/foo/SKILL.md'

test('指示だけが写り、置き換え・追加・削除を正本に反映する', () => {
  put(root, main, 'before')
  put(root, skill, 'delete')
  put(root, 'settings.json', 'ignore')
  const copied = run(api.copyInto(cfg))
  expect(Object.fromEntries(copied)).toEqual({ [main]: sha('before'), [skill]: sha('delete') })
  expect(run(api.list)).toEqual(
    expect.arrayContaining([
      { path: main, size: 6, hash: sha('before') },
      { path: skill, size: 6, hash: sha('delete') },
    ]),
  )
  expect(read(cfg, main)).toBe('before')
  expect(existsSync(join(cfg, 'settings.json'))).toBe(false)
  put(cfg, 'replacement', 'after')
  renameSync(join(cfg, 'replacement'), join(cfg, main))
  rmSync(join(cfg, skill))
  put(cfg, 'skills/new/data', Buffer.from([0, 255]))
  put(cfg, 'settings.json', 'agent')
  put(cfg, 'rules/ignored', 'ignored')
  const result = run(api.reflect(cfg, copied))
  expect(result._tag).toBe('reflected')
  if (result._tag !== 'reflected') throw new Error(result.reason)
  expect(result.changes).toHaveLength(3)
  expect(result.changes).toEqual(
    expect.arrayContaining([
      { path: main, kind: 'modified', result: 'applied' },
      { path: skill, kind: 'removed', result: 'applied' },
      { path: 'skills/new/data', kind: 'added', result: 'applied' },
    ]),
  )
  expect(read(root, main)).toBe('after')
  expect(existsSync(join(root, 'skills/foo'))).toBe(false)
  expect(readFileSync(join(root, 'skills/new/data'))).toEqual(Buffer.from([0, 255]))
  expect(read(root, 'settings.json')).toBe('ignore')
  expect(existsSync(join(root, 'rules'))).toBe(false)
})

test('リンク・特殊ファイル・深さ・大きさ・名前を断り、配下にあった指示は消さない', () => {
  put(root, main, 'old')
  put(root, skill, 'keep')
  put(home, 'outside/secret', 'private')
  const copied = run(api.copyInto(cfg))
  rmSync(join(cfg, main))
  symlinkSync(join(home, 'outside/secret'), join(cfg, main))
  rmSync(join(cfg, 'skills/foo'), { recursive: true })
  symlinkSync(join(home, 'outside'), join(cfg, 'skills/foo'))
  const deep = 'skills/a/b/c/d/e/f/too-deep'
  put(cfg, deep, 'not allowed')
  put(cfg, 'skills/a/big', Buffer.alloc(limits.fileBytes + 1))
  put(cfg, 'skills/Bad/SKILL.md', 'not a skill')
  put(cfg, 'skills/file', 'not a directory')
  execFileSync('mkfifo', [join(cfg, 'skills/a/pipe')])
  const result = run(api.reflect(cfg, copied))
  if (result._tag !== 'reflected') throw new Error(result.reason)
  expect(result.changes.map((c) => c.path).toSorted()).toEqual(
    [
      main,
      'skills/foo',
      'skills/a/pipe',
      'skills/a/big',
      deep,
      'skills/Bad',
      'skills/file',
    ].toSorted(),
  )
  for (const c of result.changes) {
    expect(c.result).toBe('rejected')
    expect(c.reason).toBeTruthy()
    expect(c.kind).toBe(c.path === main || c.path === 'skills/foo' ? 'modified' : 'added')
  }
  expect(read(root, skill)).toBe('keep')
  expect(read(root, main)).toBe('old')
  expect(read(home, 'outside/secret')).toBe('private')
  expect(run(api.list)).toHaveLength(2)
})

test.skipIf(process.getuid?.() === 0)('読めないディレクトリは削除ではない', () => {
  put(root, skill, 'keep')
  const copied = run(api.copyInto(cfg))
  chmodSync(join(cfg, 'skills/foo'), 0)
  try {
    const result = run(api.reflect(cfg, copied))
    expect(result).toEqual({
      _tag: 'reflected',
      changes: [
        {
          path: 'skills/foo',
          kind: 'modified',
          result: 'rejected',
          reason: expect.stringContaining('EACCES'),
        },
      ],
    })
    expect(read(root, skill)).toBe('keep')
  } finally {
    chmodSync(join(cfg, 'skills/foo'), 0o700)
  }
})

test('ほかの実行の保存や利用者による作成・削除を上書きしない', () => {
  put(root, main, 'before')
  put(root, skill, 'before')
  const second = join(home, 'second')
  mkdirSync(second)
  const firstCopy = run(api.copyInto(cfg)),
    secondCopy = run(api.copyInto(second))
  put(cfg, main, 'first')
  put(second, main, 'second')
  rmSync(join(second, skill))
  put(second, 'skills/foo/new', 'second')
  run(api.reflect(cfg, firstCopy))
  run(api.write({ path: 'skills/foo/new', content: 'user' }))
  rmSync(join(root, skill))
  const result = run(api.reflect(second, secondCopy))
  if (result._tag !== 'reflected') throw new Error(result.reason)
  expect(result.changes).toHaveLength(3)
  expect(result.changes.every((c) => c.result === 'conflict')).toBe(true)
  expect(read(root, main)).toBe('first')
  expect(read(root, 'skills/foo/new')).toBe('user')
  expect(existsSync(join(root, skill))).toBe(false)
})

test('存在しない正本・空の内容・バイト数・古い版を区別する', () => {
  expect(run(api.list)).toEqual([])
  expect(failure(api.read(skill))._tag).toBe('UserInstructionNotFound')
  const empty = run(api.write({ path: skill, content: '' }))
  expect(failure(api.write({ path: skill, content: 'new' }))._tag).toBe('UserInstructionsConflict')
  const next = run(api.write({ path: skill, content: '日本語', hash: empty.hash }))
  expect(next.size).toBe(9)
  expect(run(api.list)).toEqual([next])
  expect(run(api.read(skill))).toEqual({ path: skill, hash: next.hash, content: '日本語' })
  expect(failure(api.write({ path: skill, content: 'stale', hash: empty.hash }))._tag).toBe(
    'UserInstructionsConflict',
  )
  expect(failure(api.remove(skill, empty.hash))._tag).toBe('UserInstructionsConflict')
  expect(read(root, skill)).toBe('日本語')
  run(api.remove(skill, next.hash))
  expect(failure(api.remove(skill, next.hash))._tag).toBe('UserInstructionsConflict')
  expect(existsSync(join(root, 'skills/foo'))).toBe(false)
  expect(existsSync(join(root, 'skills'))).toBe(true)
})

test('公開する操作は不正なパスと 1 ファイルの上限を断る', () => {
  for (const p of [
    '',
    'other',
    '/CLAUDE.md',
    'skills/',
    'skills/a',
    'skills/Bad/x',
    `skills/${'x'.repeat(65)}/a`,
    'skills/a/.',
    'skills/a/../x',
    'skills/a//b',
    'skills/a/b/',
    'skills/a/x\\y',
    'skills/a/x\0y',
    'skills/a/b/c/d/e/f/g',
  ]) {
    expect(failure(api.read(p))._tag).toBe('UserInstructionsRejected')
    expect(failure(api.write({ path: p, content: 'x' }))._tag).toBe('UserInstructionsRejected')
    expect(failure(api.remove(p, 'x'))._tag).toBe('UserInstructionsRejected')
  }
  expect(
    failure(api.write({ path: main, content: 'あ'.repeat(limits.fileBytes / 3 + 1) }))._tag,
  ).toBe('UserInstructionsRejected')
  expect(run(api.list)).toEqual([])
})

test('正本側のリンクもたどらず、配下へ追加・変更しない', () => {
  put(root, skill, 'before')
  put(home, 'outside/SKILL.md', 'private')
  const copied = run(api.copyInto(cfg))
  rmSync(join(root, 'skills/foo'), { recursive: true })
  symlinkSync(join(home, 'outside'), join(root, 'skills/foo'))
  put(cfg, skill, 'run')
  put(cfg, 'skills/foo/new', 'run')
  const result = run(api.reflect(cfg, copied))
  if (result._tag !== 'reflected') throw new Error(result.reason)
  expect(result.changes.map((c) => c.result)).toEqual(['conflict', 'conflict'])
  expect(failure(api.read(skill))._tag).toBe('UserInstructionsRejected')
  expect(failure(api.write({ path: 'skills/foo/new', content: 'api' }))._tag).toBe(
    'UserInstructionsRejected',
  )
  expect(read(home, 'outside/SKILL.md')).toBe('private')
  expect(existsSync(join(home, 'outside/new'))).toBe(false)
})

for (const quota of ['files', 'directories', 'bytes'] as const) {
  test(`正本と実行が別々に上限内でも、合わせて超えるなら何も書かない (${quota})`, () => {
    put(root, main, '')
    const copied = run(api.copyInto(cfg))
    if (quota === 'files') {
      for (let i = 1; i < limits.files; i++) put(root, `skills/other/${i}`, '')
    } else if (quota === 'directories') {
      for (let i = 1; i < limits.files; i++)
        mkdirSync(join(root, `skills/${i}`), { recursive: true })
    } else {
      const block = Buffer.alloc(limits.fileBytes)
      for (let i = 0; i < limits.totalBytes / limits.fileBytes; i++)
        put(root, `skills/other/${i}`, block)
    }
    put(cfg, main, 'modified')
    put(cfg, 'skills/new/file', 'x')
    expect(run(api.reflect(cfg, copied))).toEqual({
      _tag: 'notReflected',
      reason: quota === 'bytes' ? 'tooLarge' : 'tooManyFiles',
    })
    expect(failure(api.write({ path: 'skills/new/file', content: 'x' }))._tag).toBe(
      'UserInstructionsRejected',
    )
    expect(read(root, main)).toBe('')
    expect(existsSync(join(root, 'skills/new'))).toBe(false)
  })
}

test('空ディレクトリや不正な項目だけでも走査の件数を制限する', () => {
  for (let i = 0; i <= limits.files; i++) {
    mkdirSync(join(cfg, `skills/${i}`), { recursive: true })
    put(root, `skills/${i}`, 'invalid')
  }
  expect(failure(api.copyInto(cfg))._tag).toBe('UserInstructionsRejected')
  expect(failure(api.list)._tag).toBe('UserInstructionsRejected')
  rmSync(join(root, 'skills'), { recursive: true })
  put(cfg, main, 'ignored')
  expect(run(api.reflect(cfg, new Map()))).toEqual({ _tag: 'notReflected', reason: 'tooManyFiles' })
  expect(existsSync(join(root, main))).toBe(false)
})

test.skipIf(process.getuid?.() === 0)(
  '削除に失敗しても別の変更を反映し、空かなかった容量は使わない',
  () => {
    const block = Buffer.alloc(limits.fileBytes)
    put(root, skill, block)
    put(root, main, '')
    for (let i = 1; i < limits.totalBytes / block.length; i++) put(root, `skills/other/${i}`, block)
    const copied = run(api.copyInto(cfg))
    rmSync(join(cfg, skill))
    put(cfg, 'skills/new/file', 'x')
    rmSync(join(cfg, main))
    const dir = join(root, 'skills/foo')
    chmodSync(dir, 0o500)
    try {
      const result = run(api.reflect(cfg, copied))
      if (result._tag !== 'reflected') throw new Error(result.reason)
      expect(result.changes.map((c) => [c.path, c.result])).toEqual(
        expect.arrayContaining([
          [main, 'applied'],
          [skill, 'rejected'],
          ['skills/new/file', 'rejected'],
        ]),
      )
      expect(existsSync(join(root, main))).toBe(false)
      expect(existsSync(join(root, skill))).toBe(true)
      expect(existsSync(join(root, 'skills/new/file'))).toBe(false)
    } finally {
      chmodSync(dir, 0o700)
    }
  },
)

test('同じファイルの別の綴りを新規ファイルとして上書きしない', () => {
  const alias = 'skills/foo/skill.md'
  const copied = run(api.copyInto(cfg))
  put(root, skill, 'original')
  put(cfg, alias, 'new')
  const sameFile = existsSync(join(root, alias))
  if (sameFile)
    expect(failure(api.write({ path: alias, content: 'overwrite' }))._tag).toBe(
      'UserInstructionsConflict',
    )
  const result = run(api.reflect(cfg, copied))
  if (result._tag !== 'reflected') throw new Error(result.reason)
  expect(result.changes.map((c) => c.result)).toEqual([sameFile ? 'conflict' : 'applied'])
  expect(read(root, skill)).toBe('original')
})
