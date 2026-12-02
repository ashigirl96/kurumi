import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { agentConfigDir } from '@kurumi/agent-runtime/paths'
import { findConnection, listConnections } from '@kurumi/connections/store'
import { listAssignments } from '@kurumi/instance/assignment'
import { getSlackUser, listAgents, listChannels } from '@kurumi/instance/store'
import { Effect } from 'effect'

import { dbLayer } from './db.ts'
import { StartupFailure, failure } from './exit-codes.ts'
import { type Origin, type Places, openHome } from './home.ts'
import { lockAndRecordRelease } from './host-lock.ts'
import { connectorHostImage, hostImage } from './image.ts'
import { type LegacyRecord, readLegacyLedger } from './legacy-ledger.ts'
import { lockSupported, tryLock } from './lock.ts'
import { nameRule } from './names.ts'
import { agentDir, instanceDbPath, instanceDir, slackLockPath } from './paths.ts'
import { isUpdating } from './update-lock.ts'

export type AgentSettings = {
  readonly name: string
  readonly model: string | undefined
  readonly git: { readonly name: string; readonly email: string }
  /** Channel の app の Connection の id */
  readonly slackApp: string
}

/** app の無い Agent は会話を持たないので、動かすのは Slack の app を割り当てた Agent だけ */
export type HostSettings = {
  readonly agents: readonly AgentSettings[]
  readonly slackUserId: string
}

type SettingsRows = Effect.Success<ReturnType<typeof readRows>>

const readRows = (path: string) =>
  Effect.all({
    agents: listAgents,
    channels: listChannels,
    slackUser: getSlackUser,
  }).pipe(Effect.provide(dbLayer(path, 'check')))

const settingsOf = (rows: SettingsRows, hasConfig: (agent: string) => boolean): HostSettings => {
  const slackAppOf = (agent: string) => rows.channels.find((c) => c.agent === agent)?.connectionId
  const running = rows.agents.filter((a) => slackAppOf(a.name) !== undefined)
  if (running.length === 0)
    throw new Error('no agent has a Slack app; assign one with kurumi agent set --slack-app')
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
      slackApp: slackAppOf(name)!,
    }
  })
  return { agents, slackUserId: rows.slackUser }
}

export type StartupOptions = {
  readonly origin: Origin
  readonly places: Places
  readonly homePath: string
  readonly instance: string
}

/** Instance の DB を確かめるまでの起動。ロックの fd は閉じずに持ち続け、プロセスが終わればカーネルが手放す。値は読まない。 */
export const startupHead = ({ origin, places, homePath, instance }: StartupOptions) =>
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

    return { settings, dir, home: kurumiHome, image, connectorImage }
  })

/** 動かす Agent ごとに、Assignment の指す Connection が保管にあり、モデルの Connection が 1 つ CLI の Route に載っていること */
export const checkAgentConnections = (home: string, instance: string, settings: HostSettings) =>
  Effect.gen(function* () {
    const stored = new Map((yield* listConnections).map((c) => [c.id, c]))
    const assignments = yield* listAssignments
    const ledger = yield* Effect.sync((): LegacyRecord[] => {
      try {
        return readLegacyLedger(home)
      } catch {
        return []
      }
    })
    for (const { name: agent, slackApp } of settings.agents) {
      const mine = assignments.filter((a) => a.agent === agent)
      for (const id of [slackApp, ...mine.map((a) => a.connectionId)])
        if (!stored.has(id)) {
          const old = ledger.find((r) => r.id === id)
          yield* failure(
            'credential',
            old
              ? `agent ${agent} uses credential ${old.name} of the old ledger, which is not a connection yet; run kurumi connection import`
              : `agent ${agent} uses a connection (${id}) that is not in the store`,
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

/** Channel の app ごとに、同じ app を使う別の Host が動いていないことを確かめる。目印は Connection の account から作り、Slack には問い合わせない */
export const lockSlackApps = (places: Places, settings: HostSettings) =>
  Effect.gen(function* () {
    for (const { name: agent, slackApp } of settings.agents) {
      const app = yield* findConnection({ id: slackApp })
      const account = yield* app?.account
        ? Effect.succeed(app.account)
        : failure('credential', `the Slack app of agent ${agent} has no account`)
      const slackLock = slackLockPath(places.locks, account)
      const fd = yield* Effect.try({
        try: () => {
          mkdirSync(dirname(slackLock), { recursive: true })
          return tryLock(slackLock)
        },
        catch: (e) => failure('slackApp', e),
      })
      if (fd === undefined)
        yield* failure(
          'slackApp',
          `Slack app ${app?.name} is already used by another running instance`,
        )
    }
  }).pipe(Effect.mapError((e) => (e instanceof StartupFailure ? e : failure('credential', e))))
