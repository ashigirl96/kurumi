import type { IncomingHttpHeaders } from 'node:http'

import type { Refusal } from './request.ts'

const malformed = (message: string): Refusal => ({ kind: 'malformed', message })

// 判断した path と送る path を同じ byte にするため、意味が変わりうる書き方は、直さずに断る。
const forbiddenEscape = /%(2f|5c|2e|00|3b)/i

/** 変換しない。受け取った書き方のまま送れるものだけを通し、ほかは `malformed` で断る */
export const normalizeTarget = (
  raw: string,
): { readonly path: string; readonly query: string } | Refusal => {
  if (!raw.startsWith('/')) return malformed('request-target は / で始まる path だけを受け付ける。')
  if (/[^\x21-\x7e]/.test(raw))
    return malformed('request-target に、制御文字・空白・ASCII でない文字は書けない。')
  if (raw.includes('#')) return malformed('request-target に # は書けない。')
  const q = raw.indexOf('?')
  const path = q < 0 ? raw : raw.slice(0, q)
  const query = q < 0 ? '' : raw.slice(q)
  if (path.includes('\\')) return malformed('path に \\ は書けない。')
  if (/%(?![0-9a-f]{2})/i.test(path)) return malformed('path に壊れた % がある。')
  if (forbiddenEscape.test(path))
    return malformed(
      'path に、区切りや . と ; を符号化した書き方（%2f %5c %2e %00 %3b）は書けない。',
    )
  const segments = path === '/' ? [] : path.slice(1).split('/')
  for (const [i, s] of segments.entries()) {
    if (s === '' && i < segments.length - 1) return malformed('path に空の区切り（//）は書けない。')
    // Tomcat などは `..;x` の `;` 以降を捨てて `..` と読む。
    const head = s.split(';')[0]
    if (head === '.' || head === '..') return malformed('path に . と .. の区切りは書けない。')
  }
  const problem = queryProblem(query)
  if (problem !== undefined) return malformed(problem)
  return { path, query }
}

// 上流が method や path を、判断した値とは別のものに読み替えうるヘッダー。
const overrides = [
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
  'x-original-url',
  'x-original-uri',
  'x-rewrite-url',
  'x-forwarded-path',
  'x-forwarded-prefix',
  'x-forwarded-uri',
]

// クエリで method を読み替えるフレームワークの名前（Rails、Laravel など）。`method` は正当な引数に使われるので入れない。
const methodQueryNames = ['_method', 'x_http_method_override']

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replaceAll('+', ' '))
  } catch {
    return undefined
  }
}

const hasControl = (s: string) =>
  Array.prototype.some.call(s, (c: string) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)

// PHP などは名前の `.`・空白・`[` を `_` に読み替え、`;` を区切りに読み、NUL で名前を切る上流がある。
// 一覧を足し続けないよう、`&` と `;` で分け、頭の空白を捨てて名前の字を同じとみなし、復号できない名前と値と制御文字を断る。
const queryProblem = (query: string): string | undefined => {
  for (const pair of query.slice(1).split(/[&;]/)) {
    const [rawName = '', ...rest] = pair.split('=')
    const name = decode(rawName)
    if (name === undefined) return 'クエリの名前の % を復号できない。'
    const value = decode(rest.join('='))
    if (value === undefined) return 'クエリの値の % を復号できない。'
    if (hasControl(name) || hasControl(value)) return 'クエリに制御文字は書けない。'
    const folded = name
      .trimStart()
      .toLowerCase()
      .replaceAll(/[.\s[-]/g, '_')
    if (methodQueryNames.some((n) => folded === n || folded.startsWith(`${n}_`)))
      return 'method を上書きするクエリは、通さない。'
  }
  return undefined
}

/** 判断した method・path と、上流が実行するものが食い違いうるヘッダー */
export const methodOverride = (headers: IncomingHttpHeaders): Refusal | undefined => {
  const found = overrides.find((h) => headers[h] !== undefined)
  return found === undefined
    ? undefined
    : malformed(`method や path を上書きするヘッダー ${found} は、通さない。`)
}
