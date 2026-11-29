import { agentImageTag } from '@kurumi/agent-runtime/sandbox'

import type { System } from './system.ts'

export const prepareImage = async (
  system: System,
  contextDir: string,
  { rebuild }: { rebuild: boolean },
): Promise<string> => {
  const tag = agentImageTag(`${contextDir}/Dockerfile`)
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
