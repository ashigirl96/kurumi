import { readFileSync, writeFileSync } from 'node:fs'

import { type Engine, run } from '../../connector-container/wire.ts'

/** 台帳どおりに動く Connector。口の手順は本物の `wire.ts` で、差し替えるのは Engine だけ */
type Step =
  /** Host に要求を頼み、結果を `replies` に覚える。断られたら（`refused`）その理由で失敗する */
  | { readonly kind: 'request'; readonly request: unknown }
  /** 口の手順を破る行を、そのまま標準出力に書く */
  | { readonly kind: 'raw'; readonly line: string }
  /** 自分の呼び出しの番号ではない番号で要求を頼む */
  | { readonly kind: 'request-as'; readonly call: string; readonly request: unknown }
  /** Host に要求を頼み、答えを待たずに `afterMs` の後でプロセスごと落ちる */
  | { readonly kind: 'request-then-crash'; readonly request: unknown; readonly afterMs: number }
  /** 入力の `src`（Host が置いたファイルの path）を大文字にして、`out.txt` に書く */
  | { readonly kind: 'shout-file' }
  | { readonly kind: 'hang' }
  | { readonly kind: 'return'; readonly value: unknown }
  | { readonly kind: 'fail'; readonly error: string }

export type Script = {
  readonly actions: Readonly<Record<string, readonly Step[]>>
}

const script: Script = JSON.parse(process.env['FAKE_CONNECTOR_SCRIPT'] ?? '{"actions":{}}')

type AsyncFunctionConstructor = new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>

const isConstructor = (f: unknown): f is AsyncFunctionConstructor => typeof f === 'function'

const asyncFunction: unknown = (async () => {}).constructor

const engine: Engine = {
  list: async () => Object.keys(script.actions).map((action) => ({ action, description: action })),
  describe: async (action) =>
    action in script.actions ? { action, description: action, input: {}, output: null } : undefined,
  // 本文は、Host に要求を頼む関数 `request` と `input` が見える関数の本体。本物の Codemode の Action と同じく、断られると投げる
  run: async (body, input, io) => {
    if (!isConstructor(asyncFunction)) throw new Error('no async function constructor')
    return await new asyncFunction('input', 'request', body)(input, async (request: unknown) => {
      const reply = await io.request(request)
      if (reply.kind === 'refused')
        throw new Error(`refused: ${reply.refusal.kind}: ${reply.refusal.message}`)
      if (reply.kind === 'unknown') throw new Error('the result of the request is unknown')
      return { status: reply.status, body: Buffer.from(reply.body64, 'base64').toString() }
    })
  },
  invoke: async (action, _input, io) => {
    const steps = script.actions[action]
    if (!steps) throw new Error(`unknown action ${action}`)
    const replies: unknown[] = []
    const { src } = (_input ?? {}) as { src?: string }
    for (const step of steps) {
      if (step.kind === 'request') {
        const reply = await io.request(step.request)
        if (reply.kind === 'refused')
          throw new Error(`refused: ${reply.refusal.kind}: ${reply.refusal.message}`)
        if (reply.kind === 'unknown') throw new Error('the result of the request is unknown')
        replies.push({
          status: reply.status,
          body: Buffer.from(reply.body64, 'base64').toString(),
        })
      } else if (step.kind === 'request-then-crash') {
        void io.request(step.request)
        await Bun.sleep(step.afterMs)
        process.exit(1)
      } else if (step.kind === 'request-as')
        process.stdout.write(
          `${JSON.stringify({ t: 'request', call: step.call, seq: 1, request: step.request })}\n`,
        )
      else if (step.kind === 'raw') process.stdout.write(`${step.line}\n`)
      else if (step.kind === 'shout-file') {
        writeFileSync(`${io.outDir}/out.txt`, readFileSync(src ?? '', 'utf8').toUpperCase())
        replies.push({ read: src })
      } else if (step.kind === 'hang') await new Promise(() => {})
      else if (step.kind === 'fail') throw new Error(step.error)
      else return step.value
    }
    return { replies }
  },
}

await run(engine)
