import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { agentConfigDir } from '@kurumi/agent-runtime/paths'
import type { ScheduleLimits } from '@kurumi/agent-runtime/schedule/store'
import type { Connection } from '@kurumi/connections/model'
import { findConnection, listConnections } from '@kurumi/connections/store'
import { noDb } from '@kurumi/home/db'
import { dbLayer } from '@kurumi/home/db-layer'
import { StartupFailure, failure } from '@kurumi/home/exit-codes'
import { type Origin, type Places, openHome } from '@kurumi/home/home'
import { lockAndRecordRelease } from '@kurumi/home/host-lock'
import { connectorHostImage, hostImage } from '@kurumi/home/image'
import { lockSupported, tryLock } from '@kurumi/home/lock'
import { agentDir, dbPath, slackLockPath } from '@kurumi/home/paths'
import { isUpdating } from '@kurumi/home/update-lock'
import { type AssignmentRow, listAssignments } from '@kurumi/settings/assignment'
import {
  defaultOccurrenceSlots,
  defaultScheduleDays,
  defaultScheduleLimit,
} from '@kurumi/settings/schema'
import {
  SettingsDb,
  getAgentScheduleLimits,
  getOccurrenceSlots,
  getSlackUser,
  listAgents,
  listChannels,
} from '@kurumi/settings/store'
import { Effect } from 'effect'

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
}

const noSlackUser = 'no Slack user is set; set it with kurumi set --slack-user'

/** `kurumi set --slack-user` は動いている Host にも効くので、利用者は持ち続けず、使うたびに読む */
export const slackUserOf = (db: SettingsDb['Service']): Effect.Effect<string, Error> =>
  getSlackUser.pipe(
    Effect.provideService(SettingsDb, db),
    Effect.mapError((e) => new Error(`cannot read the Slack user: ${e.message}`)),
    Effect.flatMap((user) =>
      user === undefined ? Effect.fail(new Error(noSlackUser)) : Effect.succeed(user),
    ),
  )

/** 読めないときは、予定の回を止めないよう既定に戻す */
export const occurrenceSlotsOf = (db: SettingsDb['Service']): Effect.Effect<number> =>
  getOccurrenceSlots.pipe(
    Effect.provideService(SettingsDb, db),
    Effect.orElseSucceed(() => defaultOccurrenceSlots),
  )

/** 読めないときは、登録を止めないよう既定に戻す */
export const scheduleLimitsOf =
  (db: SettingsDb['Service']) =>
  (agent: string): Effect.Effect<ScheduleLimits> =>
    getAgentScheduleLimits(agent).pipe(
      Effect.provideService(SettingsDb, db),
      Effect.orElseSucceed(() => ({ active: defaultScheduleLimit, days: defaultScheduleDays })),
    )

type SettingsRows = Effect.Success<ReturnType<typeof readRows>>

const readRows = (path: string) =>
  Effect.all({
    agents: listAgents,
    channels: listChannels,
    slackUser: getSlackUser,
  }).pipe(Effect.provide(dbLayer(path, 'check')))

const hasConfigIn = (home: string) => (agent: string) =>
  existsSync(agentConfigDir(agentDir(home, agent)))

type AgentRow = SettingsRows['agents'][number]

/** 動かす条件のうち、Agent の行と置き場所だけで決まるもの。満たさなければ投げる */
const agentSettingsOf = (
  { name, model, gitName, gitEmail }: AgentRow,
  slackApp: string,
  hasConfig: (agent: string) => boolean,
): AgentSettings => {
  if (!gitName || !gitEmail)
    throw new Error(`agent ${name} has no git name or email; set them with kurumi agent set`)
  if (!hasConfig(name))
    throw new Error(
      `agent ${name} has no config directory; apply the migrations with kurumi migrate in development, or kurumi update in production`,
    )
  return { name, model: model ?? undefined, git: { name: gitName, email: gitEmail }, slackApp }
}

const settingsOf = (rows: SettingsRows, hasConfig: (agent: string) => boolean): HostSettings => {
  const slackAppOf = (agent: string) => rows.channels.find((c) => c.agent === agent)?.connectionId
  const running = rows.agents.filter((a) => slackAppOf(a.name) !== undefined)
  if (running.length === 0)
    throw new Error('no agent has a Slack app; assign one with kurumi agent set --slack-app')
  if (rows.slackUser === undefined) throw new Error(noSlackUser)
  return { agents: running.map((a) => agentSettingsOf(a, slackAppOf(a.name)!, hasConfig)) }
}

export type StartupOptions = {
  readonly origin: Origin
  readonly places: Places
  readonly homePath: string
}

export const startupHead = ({ origin, places, homePath }: StartupOptions) =>
  Effect.gen(function* () {
    if (!lockSupported) yield* failure('config', 'the host needs macOS (file locks)')
    const kurumiHome = yield* Effect.try({
      try: () => openHome(homePath, origin, places, 'open'),
      catch: (e) => failure('config', e),
    })
    const home = kurumiHome.path
    if (!existsSync(dbPath(home))) yield* failure('config', noDb(home))
    const hostLock = yield* Effect.try({
      try: () => lockAndRecordRelease(home, origin),
      catch: (e) => failure('config', e),
    })
    if (hostLock === undefined) yield* failure('lock', `another host holds the lock of ${home}`)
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

    const rows = yield* readRows(dbPath(home)).pipe(Effect.mapError((e) => failure('config', e)))
    const settings = yield* Effect.try({
      try: () => settingsOf(rows, hasConfigIn(home)),
      catch: (e) => failure('config', e),
    })

    return { settings, home: kurumiHome, image, connectorImage }
  })

/** Assignment の指す Connection が保管にあり、モデルの Connection が 1 つ CLI の Route に載っていること */
const checkAgentConnection = (
  stored: ReadonlyMap<string, Connection>,
  assignments: readonly AssignmentRow[],
  { name: agent, slackApp }: AgentSettings,
) =>
  Effect.gen(function* () {
    const mine = assignments.filter((a) => a.agent === agent)
    for (const id of [slackApp, ...mine.map((a) => a.connectionId)])
      if (!stored.has(id))
        yield* failure(
          'credential',
          `agent ${agent} uses a connection (${id}) that is not in the store`,
        )
    const models = mine.filter((a) => stored.get(a.connectionId)?.model)
    const [model] = models
    if (models.length !== 1 || !model)
      yield* failure(
        'config',
        `agent ${agent} needs exactly one model connection assigned, but has ${models.length}; run kurumi connection add <name> --from anthropic, then kurumi assignment add <name> --agent ${agent} --cli`,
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
          `the model connection ${connection.name} of agent ${agent} is not on the CLI route; run kurumi assignment add ${connection.name} --agent ${agent} --cli`,
        )
    }
  })

const readStored = Effect.gen(function* () {
  const stored = new Map((yield* listConnections).map((c) => [c.id, c]))
  return { stored, assignments: yield* listAssignments }
})

/** 動かす Agent ごとの、Assignment と CLI の Route の検査 */
export const checkAgentConnections = (settings: HostSettings) =>
  Effect.gen(function* () {
    const { stored, assignments } = yield* readStored
    for (const agent of settings.agents) yield* checkAgentConnection(stored, assignments, agent)
  }).pipe(Effect.mapError((e) => (e instanceof StartupFailure ? e : failure('config', e))))

/**
 * Host が動いている間に DB から読み直す、動かす Agent の望み。
 * `apps` は Slack の app を持つ Agent の全部で、動いている Agent を外すかは、これだけで決める。
 * `runnable` は、そのうち起動時と同じ検査を通ったもの。`rejected` は通らなかったものと、その理由。
 */
export type WantedAgents = {
  readonly apps: ReadonlyMap<string, string>
  readonly runnable: readonly AgentSettings[]
  readonly rejected: ReadonlyMap<string, string>
}

export const wantedAgents = (home: string) =>
  Effect.gen(function* () {
    const { agents, channels } = yield* Effect.all({ agents: listAgents, channels: listChannels })
    const { stored, assignments } = yield* readStored
    const apps = new Map(channels.map((c) => [c.agent, c.connectionId]))
    const runnable: AgentSettings[] = []
    const rejected = new Map<string, string>()
    for (const row of agents) {
      const slackApp = apps.get(row.name)
      if (slackApp === undefined) continue
      const checked = yield* Effect.try({
        try: () => agentSettingsOf(row, slackApp, hasConfigIn(home)),
        catch: (e) => failure('config', e),
      }).pipe(
        Effect.tap((a) => checkAgentConnection(stored, assignments, a)),
        Effect.result,
      )
      if (checked._tag === 'Success') runnable.push(checked.success)
      else rejected.set(row.name, checked.failure.detail)
    }
    return { apps, runnable, rejected } satisfies WantedAgents
  })

/** Channel の app の目印の lock を取り、fd を返す。同じ app を使う別の Host が動いていないことを確かめる。目印は Connection の account から作り、Slack には問い合わせない */
export const lockSlackApp = (places: Places, { name: agent, slackApp }: AgentSettings) =>
  Effect.gen(function* () {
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
      return yield* failure(
        'slackApp',
        `Slack app ${app?.name} is already used by another running host`,
      )
    return fd
  }).pipe(Effect.mapError((e) => (e instanceof StartupFailure ? e : failure('credential', e))))

/** Channel の app ごとに lock を取る。fd は Agent の名前で返し、Host が止まるまで持つか、Agent を外すときに放す */
export const lockSlackApps = (places: Places, settings: HostSettings) =>
  Effect.forEach(settings.agents, (agent) =>
    lockSlackApp(places, agent).pipe(Effect.map((fd) => [agent.name, fd] as const)),
  ).pipe(Effect.map((locks) => new Map(locks)))
