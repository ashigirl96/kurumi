#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const entrance = 'http://kurumi.invalid/v1'
const post = async (op, body) => {
  const response = await fetch(`${entrance}/${op}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    // 既定のままだと、承認を待つ間の沈黙を 6 分ほどで切る（測った）。待ちは Bash の timeout が決める
    timeout: false,
  })
  // 応答は 1 行 1 JSON。承認を待つ間は先に状態の行が来て、最後の行が結果
  return JSON.parse((await response.text()).trimEnd().split('\n').at(-1))
}
export const list = () => post('list', {})
export const describe = (connection, action) =>
  post('describe', { connection, ...(action && { action }) })
export const ask = (connection, shape) => post('ask', { connection, ...shape })
// files は file(path) の配列。入力では { "$file": "<name>" } で指す
export const call = (connection, action, input = {}, files = []) =>
  post('call', { connection, action, input, files })
export const file = (path, name = basename(path)) => ({
  name,
  mediaType: 'application/octet-stream',
  base64: readFileSync(path).toString('base64'),
})
// 結果のファイルを dir に書き、path の配列を返す
export const save = (result, dir) =>
  (result.files ?? []).map((f) => {
    const path = join(dir, f.name)
    writeFileSync(path, Buffer.from(f.base64, 'base64'))
    return path
  })

const usage = `usage:
  kurumi-action list
  kurumi-action describe <connection> [<action>]
  kurumi-action ask <connection> <METHOD> <path> [--host <host>] [--port <port>]
  kurumi-action call <connection> <action> [<input JSON>] [--file <path>]... [--out <dir>]`
if (import.meta.main) {
  const args = process.argv.slice(2)
  const take = (flag) => {
    const values = []
    for (let i = args.indexOf(flag); i !== -1; i = args.indexOf(flag))
      values.push(...args.splice(i, 2).slice(1))
    return values
  }
  const [files, out, host, port] = [take('--file'), take('--out'), take('--host'), take('--port')]
  const [op, connection, a, b] = args
  let result
  if (op === 'list') result = await list()
  else if (op === 'describe' && connection) result = await describe(connection, a)
  else if (op === 'ask' && connection && a && b)
    result = await ask(connection, {
      method: a,
      path: b,
      ...(host[0] && { host: host[0] }),
      ...(port[0] && { port: Number(port[0]) }),
    })
  else if (op === 'call' && connection && a) {
    result = await call(connection, a, b ? JSON.parse(b) : {}, files.map((f) => file(f)))
    if (result.ok && out[0]) result = { ...result, files: save(result, out[0]) }
  } else {
    console.error(usage)
    process.exit(2)
  }
  console.log(JSON.stringify(result))
  process.exit(result.ok === false ? 1 : 0)
}
