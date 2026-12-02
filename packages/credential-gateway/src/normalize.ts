import type { IncomingHttpHeaders } from 'node:http'

import type { Refusal } from './request.ts'

const malformed = (message: string): Refusal => ({ kind: 'malformed', message })

// 判断した path と送る path を同じ byte にするため、意味が変わりうる書き方は、直さずに断る。
const forbiddenEscape = /%(2f|5c|2e|00)/i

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
    return malformed('path に、区切りや . を符号化した書き方（%2f %5c %2e %00）は書けない。')
  const segments = path === '/' ? [] : path.slice(1).split('/')
  for (const [i, s] of segments.entries()) {
    if (s === '' && i < segments.length - 1) return malformed('path に空の区切り（//）は書けない。')
    if (s === '.' || s === '..') return malformed('path に . と .. の区切りは書けない。')
  }
  return { path, query }
}

const overrides = ['x-http-method-override', 'x-http-method', 'x-method-override']

/** method を上書きするヘッダー。これがあると、判断した method と上流が実行する method が食い違う */
export const methodOverride = (headers: IncomingHttpHeaders): Refusal | undefined => {
  const found = overrides.find((h) => headers[h] !== undefined)
  return found === undefined
    ? undefined
    : malformed(`method を上書きするヘッダー ${found} は、通さない。`)
}
