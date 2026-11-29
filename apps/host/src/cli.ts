import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { assignCredential, connectSlack, updateAgent } from '@kurumi/instance/store'
import { defaultApiBase } from '@kurumi/slack-channel/deliver'
import { Effect } from 'effect'

import { type Keychain, bunKeychain } from './credentials/keychain.ts'
import { type CredentialKind, readLedger } from './credentials/ledger.ts'
import {
  type CredentialEnv,
  addCredential,
  listCredentials,
  removeCredential,
  replaceCredential,
} from './credentials/ops.ts'
import { UserError, prompts } from './credentials/values.ts'
import {
  createInstance,
  defaultAgent,
  existingInstance,
  listInstances,
  readInstance,
  removeInstance,
  withInstanceDb,
} from './instances.ts'
import { createAppUrl } from './slack-app.ts'

export type CliDeps = {
  home: string
  keychain: Keychain
  slackApiBase: string
  readValues: (prompts: readonly string[]) => Promise<string[]>
  out: (line: string) => void
  err: (line: string) => void
  openUrl: (url: string) => Promise<void>
}

class UsageError extends Error {}

const usage = `usage:
  kurumi credential add <name> --kind model|github|slack [--expires YYYY-MM-DD]
  kurumi credential list
  kurumi credential replace <name>
  kurumi credential remove <name>
  kurumi instance create <name> [--from <instance>]
  kurumi instance list
  kurumi instance show <name>
  kurumi instance remove <name>
  kurumi agent set <instance> [--model m] [--git-name n] [--git-email e] [--model-credential c] [--github-credential c]
  kurumi slack connect <instance> --app <credential> --user <Slack user id>
  kurumi slack create-app [--name <app name>]`

const kinds = ['model', 'github', 'slack'] as const

const parse = <O extends Record<string, { type: 'string' }>>(
  argv: readonly string[],
  options: O,
) => {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options, allowPositionals: true })
    return { values, positionals }
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e))
  }
}

const none = (positionals: readonly string[]) => {
  if (positionals.length !== 0) throw new UsageError('unexpected argument')
}

const one = (positionals: readonly string[]) => {
  const [first] = positionals
  if (first === undefined || positionals.length !== 1) throw new UsageError('expected 1 argument')
  return first
}

const assigned = (home: string, name: string, kind: CredentialKind) => {
  const record = readLedger(home).find((r) => r.name === name)
  if (!record) throw new UserError(`no credential named ${name}`)
  if (record.kind !== kind)
    throw new UserError(`credential ${name} is a ${record.kind} credential, not ${kind}`)
  return record.id
}

const day = (iso: string) => iso.slice(0, 10)

const credentialCommand = async (
  action: string | undefined,
  rest: readonly string[],
  deps: CliDeps,
) => {
  const env: CredentialEnv = deps
  if (action === 'list') {
    none(parse(rest, {}).positionals)
    const rows = await listCredentials(env)
    for (const { record: r, status } of rows)
      deps.out(
        [r.name, r.kind, day(r.createdAt), day(r.updatedAt), r.expiresAt ?? '-', status].join('\t'),
      )
    return
  }
  if (action === 'add') {
    const { values, positionals } = parse(rest, {
      kind: { type: 'string' },
      expires: { type: 'string' },
    })
    const name = one(positionals)
    const kind = kinds.find((k) => k === values.kind)
    if (!kind) throw new UsageError('--kind must be model, github or slack')
    const input = await deps.readValues(prompts[kind])
    await addCredential(env, { name, kind, expiresAt: values.expires, values: input })
    deps.out(`added ${name} (${kind})`)
    return
  }
  if (action === 'replace') {
    const name = one(parse(rest, {}).positionals)
    const kind = readLedger(deps.home).find((r) => r.name === name)?.kind
    if (!kind) throw new UserError(`no credential named ${name}`)
    await replaceCredential(env, name, await deps.readValues(prompts[kind]))
    deps.out(`replaced ${name}`)
    return
  }
  if (action === 'remove') {
    const name = one(parse(rest, {}).positionals)
    await removeCredential(env, name)
    deps.out(`removed ${name}`)
    return
  }
  throw new UsageError(`unknown command credential ${action ?? ''}`)
}

const instanceCommand = async (
  action: string | undefined,
  rest: readonly string[],
  deps: CliDeps,
) => {
  if (action === 'create') {
    const { values, positionals } = parse(rest, { from: { type: 'string' } })
    const name = one(positionals)
    await createInstance(deps.home, name, values.from)
    deps.out(`created ${name}`)
    return
  }
  if (action === 'list') {
    none(parse(rest, {}).positionals)
    for (const i of listInstances(deps.home))
      deps.out(`${i.name}\t${i.running ? 'running' : 'stopped'}`)
    return
  }
  if (action === 'show') {
    const name = one(parse(rest, {}).positionals)
    const { agents, assignments, slack } = await readInstance(deps.home, name)
    const names = new Map(readLedger(deps.home).map((r) => [r.id, r.name]))
    const label = (id: string) => names.get(id) ?? `${id} (not in the ledger)`
    for (const a of agents) {
      deps.out(`agent ${a.name}`)
      deps.out(`  model: ${a.model ?? '-'}`)
      deps.out(`  git: ${a.gitName ?? '-'} <${a.gitEmail ?? '-'}>`)
      for (const c of assignments.filter((x) => x.agent === a.name))
        deps.out(`  ${c.purpose} credential: ${label(c.credentialId)}`)
    }
    deps.out(
      slack ? `slack: ${label(slack.credentialId)} (user ${slack.userId})` : 'slack: not connected',
    )
    return
  }
  if (action === 'remove') {
    const name = one(parse(rest, {}).positionals)
    removeInstance(deps.home, name)
    deps.out(`removed ${name}`)
    return
  }
  throw new UsageError(`unknown command instance ${action ?? ''}`)
}

const agentSet = async (rest: readonly string[], deps: CliDeps) => {
  const { values, positionals } = parse(rest, {
    model: { type: 'string' },
    'git-name': { type: 'string' },
    'git-email': { type: 'string' },
    'model-credential': { type: 'string' },
    'github-credential': { type: 'string' },
  })
  const instance = one(positionals)
  existingInstance(deps.home, instance)
  const modelId =
    values['model-credential'] && assigned(deps.home, values['model-credential'], 'model')
  const githubId =
    values['github-credential'] && assigned(deps.home, values['github-credential'], 'github')
  await withInstanceDb(
    deps.home,
    instance,
    Effect.gen(function* () {
      yield* updateAgent(defaultAgent, {
        ...(values.model !== undefined && { model: values.model }),
        ...(values['git-name'] !== undefined && { gitName: values['git-name'] }),
        ...(values['git-email'] !== undefined && { gitEmail: values['git-email'] }),
      })
      if (modelId) yield* assignCredential(defaultAgent, 'model', modelId)
      if (githubId) yield* assignCredential(defaultAgent, 'github', githubId)
    }),
  )
  deps.out(`updated agent ${defaultAgent} of ${instance}`)
}

const slackConnect = async (rest: readonly string[], deps: CliDeps) => {
  const { values, positionals } = parse(rest, { app: { type: 'string' }, user: { type: 'string' } })
  const instance = one(positionals)
  if (!values.app || !values.user) throw new UsageError('--app and --user are required')
  existingInstance(deps.home, instance)
  const id = assigned(deps.home, values.app, 'slack')
  await withInstanceDb(deps.home, instance, connectSlack(id, values.user))
  deps.out(`connected ${instance} to ${values.app}`)
}

const slackCreateApp = async (rest: readonly string[], deps: CliDeps) => {
  const { values, positionals } = parse(rest, { name: { type: 'string' } })
  none(positionals)
  const url = createAppUrl(values.name ?? 'Kurumi')
  deps.out(url)
  await deps.openUrl(url)
}

/** 0 成功、1 失敗、2 使い方の誤り */
export const runCli = async (argv: readonly string[], deps: CliDeps): Promise<number> => {
  const [group, action, ...rest] = argv
  try {
    if (group === 'credential') await credentialCommand(action, rest, deps)
    else if (group === 'instance') await instanceCommand(action, rest, deps)
    else if (group === 'agent' && action === 'set') await agentSet(rest, deps)
    else if (group === 'slack' && action === 'connect') await slackConnect(rest, deps)
    else if (group === 'slack' && action === 'create-app') await slackCreateApp(rest, deps)
    else throw new UsageError(`unknown command ${argv.join(' ')}`.trim())
    return 0
  } catch (e) {
    if (e instanceof UsageError) {
      deps.err(`${e.message}\n${usage}`)
      return 2
    }
    deps.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}

const readHidden = (prompt: string) =>
  new Promise<string>((resolve) => {
    let value = ''
    process.stderr.write(`${prompt}: `)
    process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    process.stdin.resume()
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          process.stdin.setRawMode(false)
          process.exit(130)
        }
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData)
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stderr.write('\n')
          return resolve(value)
        }
        value = ch === '\u007f' ? value.slice(0, -1) : value + ch
      }
    }
    process.stdin.on('data', onData)
  })

const readValues = async (questions: readonly string[]) => {
  if (!process.stdin.isTTY)
    return (await Bun.stdin.text()).split('\n').map((l) => l.replace(/\r$/, ''))
  const values: string[] = []
  for (const q of questions) values.push(await readHidden(q))
  return values
}

if (import.meta.main) {
  process.exit(
    await runCli(process.argv.slice(2), {
      home: process.env.KURUMI_HOME ?? join(homedir(), '.kurumi'),
      keychain: bunKeychain,
      slackApiBase: defaultApiBase,
      readValues,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      openUrl: async (url) => {
        if ((await Bun.spawn(['open', url]).exited) !== 0)
          throw new Error('could not open the browser')
      },
    }),
  )
}
