import { existsSync, ftruncateSync, mkdirSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

import { agentConfigDir } from '@kurumi/agent-runtime/paths'
import type { CredentialPurpose } from '@kurumi/instance/schema'
import { getSlackUser, listAgentCredentials, listAgents } from '@kurumi/instance/store'
import { Effect } from 'effect'

import { type Keychain } from './credentials/keychain.ts'
import { type CredentialRecord, readLedger } from './credentials/ledger.ts'
import { type SlackValue, slackValue } from './credentials/values.ts'
import { dbLayer } from './db.ts'
import { failure } from './exit-codes.ts'
import { type Origin, type Places, openHome } from './home.ts'
import { hostImage } from './image.ts'
import { lockSupported, release, tryLock } from './lock.ts'
import { nameRule } from './names.ts'
import {
  agentDir,
  hostLockPath,
  instanceDbPath,
  instanceDir,
  slackLockPath,
  updateLockPath,
} from './paths.ts'

export type AgentSettings = {
  readonly name: string
  readonly model: string | undefined
  readonly git: { readonly name: string; readonly email: string }
  readonly credentials: {
    readonly model: string
    readonly github: string
    readonly slack: string
  }
}

/** app の無い Agent は会話を持たないので、動かすのは Slack の app を割り当てた Agent だけ */
export type HostSettings = {
  readonly agents: readonly AgentSettings[]
  readonly slackUserId: string
}

export type AgentValues = {
  readonly modelToken: string
  readonly githubPat: string
  readonly slack: SlackValue
}

type SettingsRows = Effect.Success<ReturnType<typeof readRows>>

const readRows = (path: string) =>
  Effect.all({
    agents: listAgents,
    assignments: listAgentCredentials,
    slackUser: getSlackUser,
  }).pipe(Effect.provide(dbLayer(path, 'check')))

const settingsOf = (rows: SettingsRows, hasConfig: (agent: string) => boolean): HostSettings => {
  const assigned = (agent: string, purpose: CredentialPurpose) =>
    rows.assignments.find((a) => a.agent === agent && a.purpose === purpose)?.credentialId
  const running = rows.agents.filter((a) => assigned(a.name, 'slack') !== undefined)
  if (running.length === 0)
    throw new Error('no agent has a Slack app; assign one with kurumi agent set --slack-credential')
  if (rows.slackUser === undefined)
    throw new Error('the instance has no Slack user; set it with kurumi instance set --slack-user')
  const agents = running.map(({ name, model, gitName, gitEmail }) => {
    if (!gitName || !gitEmail)
      throw new Error(`agent ${name} has no git name or email; set them with kurumi agent set`)
    const required = (purpose: CredentialPurpose) => {
      const id = assigned(name, purpose)
      if (id === undefined) throw new Error(`agent ${name} has no ${purpose} credential`)
      return id
    }
    if (!hasConfig(name))
      throw new Error(
        `agent ${name} has no config directory; apply the migrations with kurumi migrate in development, or kurumi update in production`,
      )
    return {
      name,
      model: model ?? undefined,
      git: { name: gitName, email: gitEmail },
      credentials: {
        model: required('model'),
        github: required('github'),
        slack: required('slack'),
      },
    }
  })
  return { agents, slackUserId: rows.slackUser }
}

const isKind = <K extends CredentialRecord['kind']>(
  record: CredentialRecord,
  kind: K,
): record is Extract<CredentialRecord, { kind: K }> => record.kind === kind

const recordOf = <K extends CredentialRecord['kind']>(
  ledger: readonly CredentialRecord[],
  id: string,
  kind: K,
) => {
  const record = ledger.find((r) => r.id === id)
  if (!record) throw new Error(`credential ${id} is not in the ledger`)
  if (!isKind(record, kind))
    throw new Error(`credential ${record.name} is a ${record.kind} credential, not ${kind}`)
  return record
}

const readFromKeychain = (keychain: Keychain, timeoutMs: number) => (record: CredentialRecord) =>
  Effect.tryPromise({
    try: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs)
      })
      const value = await Promise.race([keychain.get(record.id), timeout]).finally(() =>
        clearTimeout(timer),
      )
      if (value === null) throw new Error('the keychain has no value')
      return value
    },
    catch: (e) =>
      failure(
        'credential',
        `cannot read credential ${record.name}: ${e instanceof Error ? e.message : String(e)}`,
      ),
  })

export type StartupOptions = {
  readonly origin: Origin
  readonly places: Places
  readonly homePath: string
  readonly instance: string
  readonly keychain: Keychain
  /** 鍵束の読み取り 1 回ごとの打ち切り。許可の画面で止まった `get` を待ち続けないため。 */
  readonly keychainTimeoutMs?: number
}

/** 鍵束を読むまでの起動。ロックの fd は閉じずに持ち続け、プロセスが終わればカーネルが手放す。 */
export const startupHead = ({
  origin,
  places,
  homePath,
  instance,
  keychain,
  keychainTimeoutMs = 5000,
}: StartupOptions) =>
  Effect.gen(function* () {
    if (!lockSupported) yield* failure('config', 'the host needs macOS (file locks)')
    if (!nameRule.test(instance)) yield* failure('config', `invalid instance name ${instance}`)
    const kurumiHome = yield* Effect.try({
      try: () => openHome(homePath, origin, places, 'open'),
      catch: (e) => failure('config', e),
    })
    const home = kurumiHome.path
    const dir = instanceDir(home, instance)
    if (!existsSync(dir)) yield* failure('config', `no instance named ${instance}`)
    const hostLock = yield* Effect.try({
      try: () => {
        const fd = tryLock(hostLockPath(home, instance))
        if (fd === undefined) return fd
        ftruncateSync(fd, 0)
        writeSync(fd, origin.kind === 'release' ? origin.commit : 'worktree', 0)
        return fd
      },
      catch: (e) => failure('config', e),
    })
    if (hostLock === undefined)
      yield* failure('lock', `another host holds the lock of instance ${instance}`)
    // host.lock を取ってから見るので、更新はこの Host を見落とさない。
    const updating = yield* Effect.try({
      try: () => {
        const fd = tryLock(updateLockPath(home), 'shared')
        if (fd !== undefined) release(fd)
        return fd === undefined
      },
      catch: (e) => failure('config', e),
    })
    if (updating)
      yield* failure('lock', 'an update is running; start the host after it has finished')
    const image = yield* Effect.try({
      try: () => hostImage(origin, home),
      catch: (e) => failure('image', e),
    })

    const rows = yield* readRows(instanceDbPath(home, instance)).pipe(
      Effect.mapError((e) => failure('config', e)),
    )
    const settings = yield* Effect.try({
      try: () =>
        settingsOf(rows, (agent) => existsSync(agentConfigDir(agentDir(home, instance, agent)))),
      catch: (e) => failure('config', e),
    })

    const records = yield* Effect.try({
      try: () => {
        const ledger = readLedger(home)
        return settings.agents.map((agent) => ({
          model: recordOf(ledger, agent.credentials.model, 'model'),
          github: recordOf(ledger, agent.credentials.github, 'github'),
          slack: recordOf(ledger, agent.credentials.slack, 'slack'),
        }))
      },
      catch: (e) => failure('credential', e),
    })

    // 目印は台帳の記録から作り、Slack には問い合わせない。
    for (const { slack } of records) {
      const slackLock = slackLockPath(places.locks, slack.teamId, slack.botId)
      const slackFd = yield* Effect.try({
        try: () => {
          mkdirSync(dirname(slackLock), { recursive: true })
          return tryLock(slackLock)
        },
        catch: (e) => failure('slackApp', e),
      })
      if (slackFd === undefined)
        yield* failure(
          'slackApp',
          `Slack app ${slack.name} is already used by another running instance`,
        )
    }

    const read = readFromKeychain(keychain, keychainTimeoutMs)
    const values = yield* Effect.forEach(
      records,
      (record) =>
        Effect.gen(function* () {
          const [modelToken, githubPat, slackStored] = yield* Effect.all(
            [read(record.model), read(record.github), read(record.slack)],
            { concurrency: 'unbounded' },
          )
          const slack = yield* Effect.try({
            try: () => slackValue(slackStored),
            catch: () =>
              failure('credential', `credential ${record.slack.name} is not a Slack value`),
          })
          return { modelToken, githubPat, slack } satisfies AgentValues
        }),
      { concurrency: 'unbounded' },
    )
    return {
      settings,
      values: Object.fromEntries(settings.agents.map((agent, i) => [agent.name, values[i]!])),
      dir,
      home: kurumiHome,
      image,
    }
  })
