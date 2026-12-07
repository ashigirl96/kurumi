import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import {
  UserInstructionNotFound,
  UserInstructionsConflict,
  UserInstructionsRejected,
  userInstructionsLimits as limits,
  type UserInstructionsChange,
  type UserInstructionsEntry,
  type UserInstructionsFile,
  type UserInstructionsReflection,
} from '@kurumi/host-api'
import { Effect, Predicate, Semaphore } from 'effect'

import { tmpDir } from './workspaces.ts'

export type Copied = ReadonlyMap<string, string>
export type UserInstructions = {
  readonly list: Effect.Effect<readonly UserInstructionsEntry[], UserInstructionsRejected>
  readonly read: (
    path: string,
  ) => Effect.Effect<UserInstructionsFile, UserInstructionNotFound | UserInstructionsRejected>
  readonly write: (input: {
    readonly path: string
    readonly content: string
    readonly hash?: string | undefined
  }) => Effect.Effect<UserInstructionsEntry, UserInstructionsConflict | UserInstructionsRejected>
  readonly remove: (
    path: string,
    hash: string,
  ) => Effect.Effect<void, UserInstructionsConflict | UserInstructionsRejected>
  readonly copyInto: (configDir: string) => Effect.Effect<Copied, UserInstructionsRejected>
  readonly reflect: (configDir: string, copied: Copied) => Effect.Effect<UserInstructionsReflection>
}

type Over = 'tooManyFiles' | 'tooLarge'
type Tree = {
  files: Map<string, Buffer>
  dirs: Set<string>
  rejected: Map<string, string>
  over?: Over
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const hasCode = (error: unknown, code: string) =>
  Predicate.hasProperty(error, 'code') && error.code === code
const hashOf = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const hashAt = (tree: Tree, path: string) => {
  const data = tree.files.get(path)
  return data && hashOf(data)
}
const entry = (path: string, data: Buffer) => ({ path, size: data.length, hash: hashOf(data) })
const atOrUnder = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`)

const checkPath = (path: string, directory = false) => {
  if (path === 'CLAUDE.md' && !directory) return
  if (path === 'skills' && directory) return
  const parts = path.split('/')
  if (parts.length - 1 > limits.depth) throw new Error(`path depth exceeds ${limits.depth}`)
  if (
    parts[0] !== 'skills' ||
    !/^[a-z0-9-]{1,64}$/.test(parts[1] ?? '') ||
    (!directory && parts.length < 3) ||
    parts
      .slice(2)
      .some((p) => p === '' || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))
  )
    throw new Error(`invalid instruction path: ${path}`)
}

const readRegular = (file: string) => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('not a regular file')
    if (stat.size > limits.fileBytes) throw new Error(`file exceeds ${limits.fileBytes} bytes`)
    const data = Buffer.allocUnsafe(stat.size + 1)
    let length = 0
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null)
      if (!count) break
      length += count
    }
    if (length !== stat.size) throw new Error('file changed while reading')
    return data.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

const readOne = (root: string, path: string) => {
  checkPath(path)
  let dir = root
  for (const part of path.split('/')) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return undefined
    if (!stat.isDirectory()) throw new Error('not a directory')
    dir = join(dir, part)
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error('not a regular file')
  return readRegular(dir)
}

const scan = (root: string, missingRootIsEmpty = false): Tree => {
  const tree: Tree = { files: new Map(), dirs: new Set(), rejected: new Map() }
  let leaves = 0
  let bytes = 0
  const visit = (path: string, optional: boolean) => {
    const full = join(root, path)
    let counted = false
    try {
      const stat = lstatSync(full, { throwIfNoEntry: false })
      if (!stat && optional) return
      if (stat?.isDirectory()) tree.dirs.add(path)
      else leaves++
      counted = true
      if (leaves > limits.files || tree.dirs.size > limits.files) {
        tree.over = 'tooManyFiles'
        return
      }
      if (!stat) throw new Error('ENOENT while reading directory')
      if (stat.isSymbolicLink()) throw new Error('symbolic link')
      checkPath(path, stat.isDirectory())
      if (stat.isDirectory()) {
        const dir = opendirSync(full)
        try {
          while (!tree.over) {
            const child = dir.readSync()
            if (child === null) break
            visit(`${path}/${child.name}`, false)
          }
        } finally {
          dir.closeSync()
        }
      } else {
        if (!stat.isFile()) throw new Error('not a regular file')
        const data = readRegular(full)
        bytes += data.length
        if (bytes > limits.totalBytes) tree.over = 'tooLarge'
        else tree.files.set(path, data)
      }
    } catch (error) {
      if (!counted && ++leaves > limits.files) tree.over = 'tooManyFiles'
      tree.rejected.set(path, reasonOf(error))
    }
  }
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false })
    if (!stat && missingRootIsEmpty) return tree
    if (!stat?.isDirectory()) throw new Error('instruction root is not a directory')
    visit('CLAUDE.md', true)
    if (!tree.over) visit('skills', true)
  } catch (error) {
    for (const path of ['CLAUDE.md', 'skills']) tree.rejected.set(path, reasonOf(error))
  }
  return tree
}

const rejectionAt = (tree: Tree, path: string) => {
  for (const [dir, reason] of tree.rejected) if (atOrUnder(path, dir)) return reason
  return undefined
}

const decisions = (copied: Copied, end: Tree, now: Tree) => {
  const changes: UserInstructionsChange[] = []
  const paths = new Set([...copied.keys(), ...end.files.keys(), ...end.rejected.keys()])
  for (const path of paths) {
    const reason = end.rejected.get(path)
    if (reason !== undefined) {
      const existed = [...copied.keys()].some((p) => atOrUnder(p, path))
      changes.push({ path, kind: existed ? 'modified' : 'added', result: 'rejected', reason })
      continue
    }
    const before = copied.get(path)
    const after = hashAt(end, path)
    if (rejectionAt(end, path) !== undefined || before === after) continue
    const changedElsewhere = rejectionAt(now, path) !== undefined || before !== hashAt(now, path)
    changes.push({
      path,
      kind: after === undefined ? 'removed' : before === undefined ? 'added' : 'modified',
      result: changedElsewhere ? 'conflict' : 'applied',
    })
  }
  return changes
}

type Edit = { path: string; data?: Buffer }

const quotaAfter = (tree: Tree, edits: readonly Edit[]): Over | undefined => {
  const dirs = new Set(tree.dirs)
  const sizes = new Map([...tree.files].map(([p, b]) => [p, b.length]))
  for (const p of tree.rejected.keys()) if (!dirs.has(p)) sizes.set(p, 0)
  for (const { path, data } of edits) {
    if (data) {
      sizes.set(path, data.length)
      for (let p = dirname(path); p !== '.'; p = dirname(p)) dirs.add(p)
    } else {
      sizes.delete(path)
      for (let p = dirname(path); p !== '.' && p !== 'skills'; p = dirname(p)) {
        if ([...sizes.keys(), ...dirs].some((child) => dirname(child) === p)) break
        dirs.delete(p)
      }
    }
  }
  if (sizes.size > limits.files || dirs.size > limits.files) return 'tooManyFiles'
  if ([...sizes.values()].reduce((n, size) => n + size, 0) > limits.totalBytes) return 'tooLarge'
  return undefined
}

const ensureDir = (path: string) => {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (!hasCode(error, 'EEXIST') || !lstatSync(path).isDirectory()) throw error
  }
}

const put = (home: string, root: string, path: string, data: Buffer, creating: boolean) => {
  let dir = root
  ensureDir(dir)
  for (const part of path.split('/').slice(0, -1)) {
    dir = join(dir, part)
    ensureDir(dir)
  }
  // 大文字・小文字を区別しないディスクでは、未登録の綴りでも既存ファイルを指しうる。
  if (creating && lstatSync(join(root, path), { throwIfNoEntry: false }))
    throw new UserInstructionsConflict({ path })
  ensureDir(tmpDir(home))
  const tmp = join(tmpDir(home), randomUUID())
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  renameSync(tmp, join(root, path))
}

const removeFile = (root: string, path: string) => {
  unlinkSync(join(root, path))
  for (let dir = dirname(path); dir !== '.' && dir !== 'skills'; dir = dirname(dir)) {
    try {
      rmdirSync(join(root, dir))
    } catch {
      break
    }
  }
}

const reflect = (
  home: string,
  root: string,
  end: Tree,
  copied: Copied,
): UserInstructionsReflection => {
  if (end.over) return { _tag: 'notReflected', reason: end.over }
  const now = scan(root, true)
  if (now.over) return { _tag: 'notReflected', reason: now.over }
  const changes = decisions(copied, end, now)
  const edits = changes.flatMap((change, index) =>
    change.result === 'applied'
      ? [{ change, index, path: change.path, data: end.files.get(change.path) }]
      : [],
  )
  // 削除と縮小を先に反映し、書き込み途中でも正本の上限を超えないようにする。
  const delta = ({ path, data }: Edit) =>
    data ? data.length - (now.files.get(path)?.length ?? 0) : -Infinity
  edits.sort((a, b) => delta(a) - delta(b))
  const over = quotaAfter(now, edits)
  if (over) return { _tag: 'notReflected', reason: over }
  let failed = false
  for (const edit of edits) {
    try {
      if (failed) {
        const actual = scan(root, true)
        const limit = actual.over ?? quotaAfter(actual, [edit])
        if (limit) throw new Error(limit)
      }
      if (edit.data) put(home, root, edit.path, edit.data, edit.change.kind === 'added')
      else removeFile(root, edit.path)
    } catch (error) {
      failed = true
      changes[edit.index] = {
        ...edit.change,
        result: error instanceof UserInstructionsConflict ? 'conflict' : 'rejected',
        reason: reasonOf(error),
      }
    }
  }
  return { _tag: 'reflected', changes }
}

const rejected = (error: unknown) => new UserInstructionsRejected({ message: reasonOf(error) })
const checkLimit = (over: Over | undefined) => {
  if (over)
    throw new Error(
      over === 'tooManyFiles'
        ? `more than ${limits.files} files or directories`
        : `more than ${limits.totalBytes} bytes`,
    )
}

export const makeUserInstructions = (home: string): Effect.Effect<UserInstructions> =>
  Effect.gen(function* () {
    const root = join(home, 'instructions')
    const lock = yield* Semaphore.make(1)
    const canonical = () => {
      const tree = scan(root, true)
      checkLimit(tree.over)
      return tree
    }
    const locked = <A, E>(operation: () => A, onError: (error: unknown) => E) =>
      lock.withPermit(Effect.try({ try: operation, catch: onError }))
    const editError = (e: unknown) => (e instanceof UserInstructionsConflict ? e : rejected(e))
    return {
      list: locked(() => [...canonical().files].map(([p, b]) => entry(p, b)), rejected),
      read: (path) =>
        locked(
          () => {
            const data = readOne(root, path)
            if (!data) throw new UserInstructionNotFound({ path })
            return { path, hash: hashOf(data), content: data.toString('utf8') }
          },
          (e) => (e instanceof UserInstructionNotFound ? e : rejected(e)),
        ),
      write: ({ path, content, hash }) =>
        locked(() => {
          checkPath(path)
          if (Buffer.byteLength(content) > limits.fileBytes)
            throw new Error(`file exceeds ${limits.fileBytes} bytes`)
          const tree = canonical()
          const reason = rejectionAt(tree, path)
          if (reason !== undefined) throw new Error(reason)
          if (tree.dirs.has(path)) throw new Error(`not a regular file: ${path}`)
          if (hashAt(tree, path) !== hash) throw new UserInstructionsConflict({ path })
          const data = Buffer.from(content)
          checkLimit(quotaAfter(tree, [{ path, data }]))
          put(home, root, path, data, hash === undefined)
          return entry(path, data)
        }, editError),
      remove: (path, hash) =>
        locked(() => {
          const data = readOne(root, path)
          if (!data || hashOf(data) !== hash) throw new UserInstructionsConflict({ path })
          removeFile(root, path)
        }, editError),
      copyInto: (configDir) =>
        locked(() => {
          const copied = new Map<string, string>()
          for (const [path, data] of canonical().files) {
            put(home, configDir, path, data, true)
            copied.set(path, hashOf(data))
          }
          return copied
        }, rejected),
      reflect: (configDir, copied) =>
        lock.withPermit(Effect.sync(() => reflect(home, root, scan(configDir), copied))),
    }
  })
