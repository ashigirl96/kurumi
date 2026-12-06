import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const agentImageDir = join(import.meta.dir, '..', 'images', 'agent-sandbox')

const filesOf = (contextDir: string, prefix = ''): string[] =>
  readdirSync(join(contextDir, prefix))
    .toSorted()
    .flatMap((entry) => {
      const name = prefix === '' ? entry : `${prefix}/${entry}`
      return statSync(join(contextDir, name)).isDirectory() ? filesOf(contextDir, name) : [name]
    })

export const agentImageTag = (contextDir = agentImageDir) => {
  const hash = createHash('sha256')
  for (const name of filesOf(contextDir))
    hash
      .update(`${name}\0`)
      .update(readFileSync(join(contextDir, name)))
      .update('\0')
  return `kurumi-v2-agent:${hash.digest('hex').slice(0, 12)}`
}

export const ensureImage = async (tag = agentImageTag(), contextDir = agentImageDir) => {
  const inspect = Bun.spawn(['docker', 'image', 'inspect', tag], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if ((await inspect.exited) === 0) return tag
  const build = Bun.spawn(['docker', 'build', '-t', tag, contextDir], {
    stdout: 2,
    stderr: 'inherit',
  })
  if ((await build.exited) !== 0) throw new Error(`docker build ${tag} failed`)
  return tag
}
