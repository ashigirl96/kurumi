const base64Value = /^[A-Za-z0-9+/_-]{16,}={0,2}$/
const maxDepth = 8

// shortcut: UTF-8 と US-ASCII だけを戻し、ほかの charset は符号のまま見せる。ほかの charset のメールを読む必要が出たら足す
const utf8Text = (bytes: Uint8Array, charset = 'utf-8') => {
  if (!/^(utf-?8|us-ascii)$/i.test(charset)) return undefined
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /[\p{Cc}--[\t\n\r]]/v.test(decoded) ? undefined : decoded
  } catch {
    return undefined
  }
}

const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff)

const quotedPrintable = (s: string, charset?: string) =>
  utf8Text(
    latin1(
      s
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))),
    ),
    charset,
  )

const strictBase64 = (s: string, charset?: string) => {
  const compact = s.replace(/\s+/g, '')
  return /^[A-Za-z0-9+/]*={0,2}$/.test(compact) && compact.length % 4 === 0
    ? utf8Text(Buffer.from(compact, 'base64'), charset)
    : undefined
}

const singleLine = (s: string) => s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// RFC 2047 は、並んだ encoded-word の間の空白を文字に含めない
const encodedWords = (header: string) =>
  header
    .replace(/(\?=)\s+(?==\?)/g, '$1')
    .replace(
      /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
      (word, charset: string, kind: string, data: string) => {
        const decoded =
          kind.toUpperCase() === 'B'
            ? strictBase64(data, charset)
            : quotedPrintable(data.replaceAll('_', ' '), charset)
        return decoded === undefined ? word : singleLine(decoded)
      },
    )

// RFC 2231 の name*・引用符の中の逃がし・丸括弧のコメント・= の前後の空白は、読み方が受け取る側で分かれるので、この形だけを読む
const contentTypeParam = String.raw`;\s*([A-Za-z0-9-]+)=(?:"([^"\\]*)"|([!#$%&'*+.^_\x60|~0-9A-Za-z-]+))`
const contentTypeForm = new RegExp(
  String.raw`^[\w.+-]+\/[\w.+-]+(?:\s*${contentTypeParam})*\s*;?\s*$`,
)

const contentTypeParams = (type: string) =>
  contentTypeForm.test(type)
    ? [...type.matchAll(new RegExp(contentTypeParam, 'g'))].map(
        (m) => [m[1]!.toLowerCase(), m[2] ?? m[3]!] as const,
      )
    : undefined

const multipart = (body: string, boundary: string, depth: number) =>
  body
    .split(new RegExp(`^(--${escapeRegExp(boundary)}(?:--)?[ \\t]*)\\r?$`, 'm'))
    .map((chunk, i) => (i % 2 === 1 ? chunk : (mail(chunk.replace(/^\r?\n/, ''), depth) ?? chunk)))
    .join('')

// 単独の CR を改行として読む受け取り手があるので、消さずに見せる
const shownLines = (s: string) => s.replace(/\r\n/g, '\n').replace(/\r/g, '␍')

const mail = (message: string, depth = 0): string | undefined => {
  const split = /\r?\n\r?\n/.exec(message)
  if (depth > maxDepth || !split || !/^[!-9;-~]+:/.test(message)) return undefined
  const head = message.slice(0, split.index).replace(/\r?\n[ \t]+/g, ' ')
  const body = message.slice(split.index + split[0].length)
  const headerValues = (name: string) =>
    [...head.matchAll(new RegExp(`^${name}:\\s*(.*)$`, 'gim'))].map((m) => m[1]!.trim())
  const types = headerValues('content-type')
  const encodings = headerValues('content-transfer-encoding')
  const type = types[0] ?? ''
  const params = type === '' ? [] : contentTypeParams(type)
  const param = (name: string) => params?.filter(([n]) => n === name).map(([, v]) => v) ?? []
  const ambiguous =
    params === undefined ||
    types.length > 1 ||
    encodings.length > 1 ||
    param('charset').length > 1 ||
    param('boundary').length > 1
  const charset = param('charset')[0]
  const boundary = /^multipart\//i.test(type) ? param('boundary')[0] : undefined
  const encoding = (encodings[0] ?? '').toLowerCase()
  const content = ambiguous
    ? body
    : boundary
      ? multipart(body, boundary, depth + 1)
      : encoding === 'base64'
        ? strictBase64(body, charset)
        : encoding === 'quoted-printable'
          ? quotedPrintable(body, charset)
          : body
  return `${shownLines(encodedWords(head))}\n\n${shownLines(content ?? body)}\n`
}

const stringLeaves = (
  value: unknown,
  at: readonly string[],
  depth = 0,
): [readonly string[], string][] =>
  typeof value === 'string'
    ? [[at, value]]
    : value !== null && typeof value === 'object' && depth < maxDepth
      ? Object.entries(value).flatMap(([k, v]) => stringLeaves(v, [...at, k], depth + 1))
      : []

const keyTokens = (json: string) =>
  [...json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter((m) => m[1] !== undefined).length

const keyCount = (value: unknown, depth: number): number | undefined => {
  if (value === null || typeof value !== 'object') return 0
  if (depth > maxDepth) return undefined
  let n = Array.isArray(value) ? 0 : Object.keys(value).length
  for (const v of Object.values(value)) {
    const inner = keyCount(v, depth + 1)
    if (inner === undefined) return undefined
    n += inner
  }
  return n
}

// 深すぎて数えきれない本文も、同じ名前の欄があるものとして扱う
const hasDuplicateKeys = (json: string, parsed: unknown) => keyTokens(json) !== keyCount(parsed, 0)

export const decodedFields = (
  json: string,
): { readonly field: readonly string[]; readonly text: string }[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  // 同じ名前の欄が 2 つあると、どちらが送られるかは受け取る側しだいなので、何も戻さない
  if (hasDuplicateKeys(json, parsed)) return []
  return stringLeaves(parsed, []).flatMap(([field, value]) => {
    const decoded = base64Value.test(value) ? utf8Text(Buffer.from(value, 'base64url')) : undefined
    if (decoded === undefined) return []
    // 文字の向きを変える記号などで、見えている順と中身をずらさせない
    return [{ field, text: (mail(decoded) ?? decoded).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD') }]
  })
}
