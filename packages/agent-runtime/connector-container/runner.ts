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
type Listed = readonly { action: string; description: string }[]

export type Engine = {
  list(): Promise<Listed>
  describe(
    action: string,
  ): Promise<{ action: string; description: string; input: unknown; output: unknown } | undefined>
  invoke(
    action: string,
    input: unknown,
    io: { call: string; outDir: string; request: (r: unknown) => Promise<Reply> },
  ): Promise<unknown>
}

// 標準出力は口の手順の行だけに使う
console.log = console.error

const maxLine = 16 * 1024 * 1024
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export const run = async (engine: Engine): Promise<void> => {
  const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`)
  const waiting = new Map<string, (reply: Reply) => void>()
  let queue: Promise<void> = Promise.resolve()

  const call = async (id: string, action: string, input: unknown) => {
    let seq = 0
    const request = (r: unknown) =>
      new Promise<Reply>((resolve) => {
        seq += 1
        waiting.set(`${id}:${seq}`, resolve)
        send({ t: 'request', call: id, seq, request: r })
      })
    try {
      const value = await engine.invoke(action, input, {
        call: id,
        outDir: `/tmp/calls/${id}/out`,
        request,
      })
      send({ t: 'done', call: id, ok: true, value: value ?? null, files: [] })
    } catch (e) {
      send({ t: 'done', call: id, ok: false, error: e instanceof Error ? e.message : String(e) })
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
      queue = queue.then(() => call(id, action, m['input']))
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
  await queue
}
