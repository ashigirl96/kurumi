import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

const hostname =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

const normalize = (line: string) =>
  line
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '')

const isHostOrIp = (name: string) => hostname.test(name) || isIP(name) !== 0

const pathOf = (home: string) => join(home, 'denied-hosts')

const readLines = (path: string): string[] => {
  if (!existsSync(path)) return []
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new Error(`cannot read ${path}`, { cause })
  }
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const nameAt = (path: string, raw: string, i: number): string | undefined => {
  const line = raw.trim()
  if (line === '' || line.startsWith('#')) return undefined
  const name = normalize(line)
  if (!isHostOrIp(name)) throw new Error(`${path}:${i + 1}: not a host name or IP address: ${line}`)
  return name
}

const namesOf = (path: string, lines: readonly string[]) =>
  lines.map((raw, i) => nameAt(path, raw, i))

export const readDeniedHosts = (home: string): ReadonlySet<string> => {
  const path = pathOf(home)
  return new Set(namesOf(path, readLines(path)).filter((n) => n !== undefined))
}

const parseInput = (host: string) => {
  const name = normalize(host.trim())
  if (!isHostOrIp(name)) throw new Error(`not a host name or IP address: ${host}`)
  return name
}

/** 同じ directory の一時ファイルに書いて置き換えるので、途中で落ちても読み手は半端なファイルを見ない */
const save = (path: string, lines: readonly string[]) => {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 })
  renameSync(tmp, path)
}

/** ファイルのほかの行（コメント・空行・書き方）はそのまま残す */
const edit = (
  home: string,
  change: (lines: string[], names: readonly (string | undefined)[]) => string[] | undefined,
) => {
  const path = pathOf(home)
  const lines = readLines(path)
  const next = change(lines, namesOf(path, lines))
  if (next) save(path, next)
  return [...readDeniedHosts(home)]
}

export const addDeniedHost = (home: string, host: string) => {
  const name = parseInput(host)
  return edit(home, (lines, names) => (names.includes(name) ? undefined : [...lines, name]))
}

export const replaceDeniedHost = (home: string, old: string, host: string) => {
  const from = parseInput(old)
  const to = parseInput(host)
  return edit(home, (lines, names) => {
    if (!names.includes(from)) throw new Error(`${old} is not a Denied Host`)
    if (from === to) return undefined
    // 置き換え先が既にあれば、元の行を消すだけにして同じ名前を 2 行にしない
    let placed = names.includes(to)
    return lines.flatMap((l, i) => {
      if (names[i] !== from) return [l]
      if (placed) return []
      placed = true
      return [to]
    })
  })
}

export const removeDeniedHost = (home: string, host: string) => {
  const name = parseInput(host)
  return edit(home, (lines, names) =>
    names.includes(name) ? lines.filter((_, i) => names[i] !== name) : undefined,
  )
}
