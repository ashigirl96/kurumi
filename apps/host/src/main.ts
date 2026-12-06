import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { templates } from '@kurumi/connections/model'
import { ConnectionError, openConnections } from '@kurumi/connections/store'

import { runOnce } from './run.ts'

const usage = `usage:
  kurumi connection add <template> [--name <name>]   read the secret from stdin (templates: ${Object.keys(templates).join(', ')})
  kurumi connection list
  kurumi connection remove <name>
  kurumi run [--connection <name>]... <prompt>`

class UsageError extends Error {}

/** main の Kurumi Home（~/.kurumi と worktree の .kurumi）と分ける */
const home = process.env['KURUMI_HOME'] ?? join(homedir(), '.kurumi-v2')

const connection = async (args: string[]) => {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' } },
  })
  const [command, target] = positionals
  const store = openConnections(home)
  try {
    if (command === 'list' && target === undefined) {
      for (const c of store.list())
        console.log(`${c.name}\t${c.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}`)
    } else if (command === 'add' && target !== undefined) {
      const template = templates[target]
      if (!template) throw new UsageError(`unknown template: ${target}`)
      const secret = (await Bun.stdin.text()).trim()
      if (!secret.startsWith(template.prefix))
        throw new ConnectionError(`the secret for ${target} must start with ${template.prefix}`)
      store.add(values.name ?? target, template.destinations, secret)
    } else if (command === 'remove' && target !== undefined) store.remove(target)
    else throw new UsageError(usage)
  } finally {
    store.close()
  }
}

const run = async (args: string[]) => {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { connection: { type: 'string', short: 'c', multiple: true } },
  })
  if (positionals.length !== 1) throw new UsageError(usage)
  const { workspace, result } = await runOnce({
    home,
    connections: values.connection ?? [],
    prompt: positionals[0]!,
    log: (e) => {
      if (e.kind !== 'sent') console.error(`kurumi: gateway ${JSON.stringify(e)}`)
    },
  })
  console.error(`kurumi: workspace ${workspace}`)
  if (result.subtype !== 'success') {
    console.error(`kurumi: the agent stopped: ${result.subtype}`)
    return 1
  }
  console.log(result.result)
  return result.is_error ? 1 : 0
}

const main = async ([command, ...rest]: string[]) => {
  try {
    if (command === 'connection') await connection(rest)
    else if (command === 'run') return await run(rest)
    else throw new UsageError(usage)
    return 0
  } catch (e) {
    if (!(e instanceof UsageError || e instanceof ConnectionError)) throw e
    console.error(e.message)
    return 2
  }
}

process.exitCode = await main(process.argv.slice(2))
