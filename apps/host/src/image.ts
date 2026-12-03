import { existsSync, readFileSync } from 'node:fs'

import { connectorImageTag } from '@kurumi/agent-runtime/connector-sandbox'
import { agentImageTag } from '@kurumi/agent-runtime/sandbox'

import type { Origin } from './home.ts'
import { imageRecordPath } from './paths.ts'
import type { System } from './system.ts'

// タグは開発の build で別の中身に付け替わるので、release は記録したイメージの ID で動かす。
export const hostImage = (origin: Origin, home: string): string => {
  if (origin.kind === 'worktree') return agentImageTag()
  const file = imageRecordPath(home, origin.commit)
  const id = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  if (id === '')
    throw new Error(`no image is recorded for release ${origin.commit}; run kurumi update`)
  return id
}

/** Connector Sandbox のイメージ。release の記録は `images/<commit>` の隣の `images/<commit>.connector` */
export const connectorHostImage = (origin: Origin, home: string): string => {
  if (origin.kind === 'worktree') return connectorImageTag()
  const file = `${imageRecordPath(home, origin.commit)}.connector`
  const id = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  if (id === '')
    throw new Error(
      `no connector image is recorded for release ${origin.commit}; run kurumi update`,
    )
  return id
}

export const prepareImage = async (
  system: System,
  contextDir: string,
  { rebuild, tag = agentImageTag(`${contextDir}/Dockerfile`) }: { rebuild: boolean; tag?: string },
): Promise<string> => {
  const inspect = () =>
    system.run({ cmd: ['docker', 'image', 'inspect', '--format', '{{.Id}}', tag] })

  const found = await inspect()
  if (found.code === 0 && !rebuild) return found.stdout.trim()

  const build = await system.run({
    cmd: ['docker', 'build', ...(rebuild ? ['--pull', '--no-cache'] : []), '-t', tag, contextDir],
    inherit: true,
  })
  if (build.code !== 0) throw new Error(`docker build failed (exit ${build.code})`)

  const built = await inspect()
  if (built.code !== 0)
    throw new Error(`docker image inspect ${tag} failed: ${built.stderr.trim()}`)
  return built.stdout.trim()
}
