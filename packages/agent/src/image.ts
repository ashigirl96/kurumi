import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const agentImageDir = join(import.meta.dir, '..', 'images', 'agent-sandbox')

export const kurumiInstructionsDir = join(agentImageDir, 'etc', 'claude-code')

/** Docker は読み取り専用の mount の中に mount 先を作れないので、Kurumi Instructions の中にこの名前の空のファイルを置く */
export const actionGuideMountPath = '.claude/rules/kurumi-actions.md'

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
  return `kurumi-agent:${hash.digest('hex').slice(0, 12)}`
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

/** イメージが Codemode のユーザーの Plugin のディレクトリに持つので、Connection が無くても読み込まれる */
export const kurumiPlugin = 'kurumi'

const actionsPath = '/opt/kurumi/actions.json'

export type ImageAction = {
  readonly plugin: string
  readonly action: string
  readonly access: 'read' | 'write'
  readonly description: string
}

const readActionsFromImage = async (tag: string): Promise<ImageAction[]> => {
  const proc = Bun.spawn(['docker', 'run', '--rm', '--network', 'none', tag, 'cat', actionsPath], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`could not read ${actionsPath} from ${tag}: ${err.trim()}`)
  // 入力の Schema は 2MB を超える一覧の大半なので、覚えるのは使う欄だけにする
  const all: ImageAction[] = JSON.parse(out)
  return all.map(({ plugin, action, access, description }) => ({
    plugin,
    action,
    access,
    description,
  }))
}

const actionsByTag = new Map<string, Promise<ImageAction[]>>()

/** イメージのタグごとに 1 度だけ取り出して覚える。失敗は覚えず、次に呼べばやり直す */
export const readActions = (tag: string): Promise<ImageAction[]> => {
  const known = actionsByTag.get(tag)
  if (known !== undefined) return known
  const read = readActionsFromImage(tag)
  actionsByTag.set(tag, read)
  read.catch(() => actionsByTag.delete(tag))
  return read
}
