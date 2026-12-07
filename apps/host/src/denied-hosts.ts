import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'

const hostname =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

const normalize = (line: string) =>
  line
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '')

const isHostOrIp = (name: string) => hostname.test(name) || isIP(name) !== 0

/** XDG Base Directory の仕様どおり、空や相対の `XDG_CONFIG_HOME` は無いものとして扱う */
export const deniedHostsPath = (env: Record<string, string | undefined>, userHome: string) => {
  const xdg = env['XDG_CONFIG_HOME']
  return `${xdg?.startsWith('/') ? xdg : `${userHome}/.config`}/kurumi/denied-hosts`
}

const readLines = (path: string): string[] => {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
      throw new Error(
        `${path} does not exist: create it with one host per line (an empty file denies no host)`,
        { cause },
      )
    }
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

export const readDeniedHosts = (path: string): ReadonlySet<string> =>
  new Set(
    readLines(path)
      .map((raw, i) => nameAt(path, raw, i))
      .filter((n) => n !== undefined),
  )
