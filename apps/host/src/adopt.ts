import type { System } from './system.ts'

const lines = (text: string) => text.split('\n').filter(Boolean)

export const removeOldDockerResources = async (system: System, instances: readonly string[]) => {
  const problems: string[] = []
  const docker = async (...args: string[]) => {
    const r = await system.run({ cmd: ['docker', ...args] })
    if (r.code !== 0) problems.push(`docker ${args.join(' ')}: ${r.stderr.trim()}`)
    return lines(r.stdout)
  }
  for (const name of instances) {
    await system.run({ cmd: ['docker', 'rm', '-f', `kurumi-relay-${name}`] })
    for (const label of [`kurumi.agent=${name}`, `kurumi.relay=${name}`]) {
      const containers = await docker('ps', '-aq', '--filter', `label=${label}`)
      if (containers.length > 0) await docker('rm', '-f', ...containers)
      const networks = await docker('network', 'ls', '-q', '--filter', `label=${label}`)
      if (networks.length > 0) await docker('network', 'rm', ...networks)
    }
  }
  return problems
}
