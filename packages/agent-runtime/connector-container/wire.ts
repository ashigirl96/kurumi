import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

type Reply =
  | {
      kind: 'response'
      status: number
      headers: readonly (readonly [string, string])[]
      body64: string
    }
  | { kind: 'refused'; refusal: { kind: string; message: string } }
  | { kind: 'unknown' }
type WireFile = { name: string; mediaType: string; base64: string }
type Listed = readonly { action: string; description: string }[]

type Io = { call: string; outDir: string; request: (r: unknown) => Promise<Reply> }

export type Engine = {
  list(): Promise<Listed>
  describe(
    action: string,
  ): Promise<{ action: string; description: string; input: unknown; output: unknown } | undefined>
  invoke(action: string, input: unknown, io: Io): Promise<unknown>
  /** Action の名前の代わりに、本文を流す。本文の中で `input` が読める */
  run(script: string, input: unknown, io: Io): Promise<unknown>
}

// 標準出力は口の手順の行だけに使う
console.log = console.error

const maxLine = 16 * 1024 * 1024
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const maxFilesBytes = 8 * 1024 * 1024
const fileName = /^[A-Za-z0-9._-]{1,128}$/

// 入力の `{ "$file": "<name>" }` を、書いたファイルの path に置き換える
const withPaths = (input: unknown, dir: string, names: ReadonlySet<string>): unknown => {
  if (Array.isArray(input)) return input.map((x) => withPaths(x, dir, names))
  if (!isObject(input)) return input
  const keys = Object.keys(input)
  if (keys.length === 1 && keys[0] === '$file') {
    const name = input['$file']
    if (typeof name !== 'string' || !names.has(name))
      throw new Error(`the input names a file that was not passed: ${String(name)}`)
    return `${dir}/${name}`
  }
  return Object.fromEntries(keys.map((k) => [k, withPaths(input[k], dir, names)]))
}

// リンクを辿らず、通常のファイルだけを返す
const readOutFiles = (dir: string): WireFile[] => {
  const files: WireFile[] = []
  let total = 0
  for (const name of readdirSync(dir).sort()) {
    const path = `${dir}/${name}`
    if (!fileName.test(name) || !lstatSync(path).isFile()) continue
    const bytes = readFileSync(path)
    total += bytes.length
    if (total > maxFilesBytes) throw new Error('the files the action wrote are over 8 MiB')
    files.push({ name, mediaType: 'application/octet-stream', base64: bytes.toString('base64') })
  }
  return files
}

export const run = async (engine: Engine): Promise<void> => {
  const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`)
  const waiting = new Map<string, (reply: Reply) => void>()
  let queue: Promise<void> = Promise.resolve()

  const call = async (
    id: string,
    job: { action: string; input: unknown; files: WireFile[] } | { script: string; input: unknown },
  ) => {
    let seq = 0
    const dir = `/tmp/calls/${id}`
    const request = (r: unknown) =>
      new Promise<Reply>((resolve) => {
        seq += 1
        waiting.set(`${id}:${seq}`, resolve)
        send({ t: 'request', call: id, seq, request: r })
      })
    try {
      mkdirSync(`${dir}/in`, { recursive: true })
      mkdirSync(`${dir}/out`, { recursive: true })
      const io = { call: id, outDir: `${dir}/out`, request }
      let value: unknown
      if ('script' in job) value = await engine.run(job.script, job.input, io)
      else {
        for (const f of job.files)
          writeFileSync(`${dir}/in/${f.name}`, Buffer.from(f.base64, 'base64'))
        value = await engine.invoke(
          job.action,
          withPaths(job.input, `${dir}/in`, new Set(job.files.map((f) => f.name))),
          io,
        )
      }
      send({
        t: 'done',
        call: id,
        ok: true,
        value: value ?? null,
        files: readOutFiles(`${dir}/out`),
      })
    } catch (e) {
      send({ t: 'done', call: id, ok: false, error: e instanceof Error ? e.message : String(e) })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  send({ t: 'ready', protocol: 1 })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (line.length > maxLine) process.exit(2)
    let m: unknown
    try {
      m = JSON.parse(line)
    } catch {
      process.exit(2)
    }
    if (!isObject(m)) process.exit(2)
    if (m['t'] === 'reply') {
      const resolve = waiting.get(`${String(m['call'])}:${String(m['seq'])}`)
      if (!resolve) process.exit(2)
      waiting.delete(`${String(m['call'])}:${String(m['seq'])}`)
      resolve(m['reply'] as Reply)
    } else if (
      m['t'] === 'call' &&
      typeof m['call'] === 'string' &&
      typeof m['action'] === 'string'
    ) {
      const id = m['call']
      const action = m['action']
      const files = Array.isArray(m['files']) ? (m['files'] as WireFile[]) : []
      queue = queue.then(() => call(id, { action, input: m['input'], files }))
    } else if (
      m['t'] === 'run' &&
      typeof m['call'] === 'string' &&
      typeof m['script'] === 'string'
    ) {
      const id = m['call']
      const script = m['script']
      queue = queue.then(() => call(id, { script, input: m['input'] }))
    } else if (m['t'] === 'list') {
      queue = queue.then(async () => {
        send({ t: 'listed', actions: await engine.list() })
      })
    } else if (m['t'] === 'describe' && typeof m['action'] === 'string') {
      const action = m['action']
      queue = queue.then(async () => {
        const d = await engine.describe(action)
        send(
          d
            ? { t: 'described', ...d }
            : { t: 'described', action, description: '', input: null, output: null },
        )
      })
    } else process.exit(2)
  }
  // 入力が閉じたら Host はもういないので、途中の呼び出しの結果は届かない。待つと Bun は CPU を回し続ける
  process.exit(0)
}
