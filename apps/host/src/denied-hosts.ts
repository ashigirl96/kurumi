import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

const hostname =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

export const readDeniedHosts = (home: string): ReadonlySet<string> => {
  const path = join(home, 'denied-hosts')
  if (!existsSync(path)) return new Set()
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new Error(`cannot read ${path}`, { cause })
  }
  const names = new Set<string>()
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const name = line
      .toLowerCase()
      .replace(/^\[(.*)\]$/, '$1')
      .replace(/\.$/, '')
    if (!hostname.test(name) && isIP(name) === 0)
      throw new Error(`${path}:${i + 1}: not a host name or IP address: ${line}`)
    names.add(name)
  })
  return names
}
