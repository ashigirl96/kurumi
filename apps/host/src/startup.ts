import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { agentConfigDir } from '@kurumi/agent-runtime/paths'
import { listConnections } from '@kurumi/connections/store'
import { listAssignments } from '@kurumi/instance/assignment'
import type { CredentialPurpose } from '@kurumi/instance/schema'
import { getSlackUser, listAgentCredentials, listAgents } from '@kurumi/instance/store'
import { Effect } from 'effect'

import { type Keychain } from './credentials/keychain.ts'
import { type CredentialRecord, readLedger } from './credentials/ledger.ts'
import { type SlackValue, slackValue } from './credentials/values.ts'
import { dbLayer } from './db.ts'
import { StartupFailure, failure } from './exit-codes.ts'
import { type Origin, type Places, openHome } from './home.ts'
import { lockAndRecordRelease } from './host-lock.ts'
import { connectorHostImage, hostImage } from './image.ts'
import { lockSupported, tryLock } from './lock.ts'
import { nameRule } from './names.ts'
import { agentDir, instanceDbPath, instanceDir, slackLockPath } from './paths.ts'
import { isUpdating } from './update-lock.ts'

export type AgentSettings = {
  readonly name: string
  readonly model: string | undefined
  readonly git: { readonly name: string; readonly email: string }
  readonly credentials: { readonly slack: string }
}

/** app の無い Agent は会話を持たないので、動かすのは Slack の app を割り当てた Agent だけ */
export type HostSettings = {
  readonly agents: readonly AgentSettings[]
  readonly slackUserId: string
}

export type AgentValues = { readonly slack: SlackValue }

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
    if (!hasConfig(name))
      throw new Error(
        `agent ${name} has no config directory; apply the migrations with kurumi migrate in development, or kurumi update in production`,
      )
    return {
      name,
      model: model ?? undefined,
      git: { name: gitName, email: gitEmail },
      credentials: { slack: assigned(name, 'slack')! },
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
      try: () => lockAndRecordRelease(home, instance, origin),
      catch: (e) => failure('config', e),
    })
    if (hostLock === undefined)
      yield* failure('lock', `another host holds the lock of instance ${instance}`)
    // host.lock を取ってから見るので、更新はこの Host を見落とさない。
    const updating = yield* Effect.try({
      try: () => isUpdating(home),
      catch: (e) => failure('config', e),
    })
    if (updating)
      yield* failure('lock', 'an update is running; start the host after it has finished')
    const image = yield* Effect.try({
      try: () => hostImage(origin, home),
      catch: (e) => failure('image', e),
    })
    const connectorImage = yield* Effect.try({
      try: () => connectorHostImage(origin, home),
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
          const slackStored = yield* read(record.slack)
          const slack = yield* Effect.try({
            try: () => slackValue(slackStored),
            catch: () =>
              failure('credential', `credential ${record.slack.name} is not a Slack value`),
          })
          return { slack } satisfies AgentValues
        }),
      { concurrency: 'unbounded' },
    )
    return {
      settings,
      values: Object.fromEntries(settings.agents.map((agent, i) => [agent.name, values[i]!])),
      dir,
      home: kurumiHome,
      image,
      connectorImage,
    }
  })

/** 動かす Agent ごとに、Assignment の指す Connection が保管にあり、モデルの Connection が 1 つ CLI の Route に載っていること */
export const checkAgentConnections = (home: string, instance: string, settings: HostSettings) =>
  Effect.gen(function* () {
    const stored = new Map((yield* listConnections).map((c) => [c.id, c]))
    const assignments = yield* listAssignments
    const ledger = yield* Effect.try({
      try: () => readLedger(home),
      catch: () => [] as CredentialRecord[],
    }).pipe(Effect.orElseSucceed(() => [] as CredentialRecord[]))
    for (const { name: agent } of settings.agents) {
      const mine = assignments.filter((a) => a.agent === agent)
      for (const a of mine)
        if (!stored.has(a.connectionId)) {
          const old = ledger.find((r) => r.id === a.connectionId)
          yield* failure(
            'credential',
            old
              ? `agent ${agent} is assigned credential ${old.name} of the old ledger, which is not a connection yet; run kurumi connection import`
              : `agent ${agent} is assigned a connection (${a.connectionId}) that is not in the store`,
          )
        }
      const models = mine.filter((a) => stored.get(a.connectionId)?.model)
      const [model] = models
      if (models.length !== 1 || !model)
        yield* failure(
          'config',
          `agent ${agent} needs exactly one model connection assigned, but has ${models.length}; run kurumi connection add <name> --from anthropic, then kurumi assignment add ${instance} <name> --agent ${agent} --cli`,
        )
      else {
        const connection = stored.get(model.connectionId)!
        const wanted = connection.routes.cli?.destinations ?? []
        if (
          wanted.length === 0 ||
          wanted.some((d) => !model.cli.some((c) => c.host === d.host && c.port === d.port))
        )
          yield* failure(
            'config',
            `the model connection ${connection.name} of agent ${agent} is not on the CLI route; run kurumi assignment add ${instance} ${connection.name} --agent ${agent} --cli`,
          )
      }
    }
  }).pipe(Effect.mapError((e) => (e instanceof StartupFailure ? e : failure('config', e))))
