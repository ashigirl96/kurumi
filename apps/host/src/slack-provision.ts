import { randomUUID } from 'node:crypto'

import { deleteAgentRows } from '@kurumi/agent-runtime/agent-removal'
import { addControlRequest } from '@kurumi/agent-runtime/control-store'
import { findCandidate } from '@kurumi/connections/candidates'
import {
  type SlackApp,
  AppRecordTaken,
  findSlackApp,
  listSlackApps,
  openSlackConfig,
  recordSlackApp,
  removeSlackApp,
} from '@kurumi/connections/slack-config'
import {
  addConnection,
  findConnection,
  readCredential,
  removeConnectionById,
} from '@kurumi/connections/store'
import { removeAgent, setChannel } from '@kurumi/settings/store'
import { slackManifest, withShortcutAndJoinEvent } from '@kurumi/slack-channel/channel'
import { Effect } from 'effect'

import { credentialOf, verifiedAccount } from './candidate-input.ts'
import type { CliDeps } from './cli-types.ts'
import type { Run } from './connection-store.ts'
import { readSettings, withDb } from './home-db.ts'
import type { KurumiHome } from './home.ts'
import {
  SlackApiError,
  createApp,
  deleteApp,
  exportManifest,
  installApp,
  setIcon,
  tokenScopes,
  tokenWorks,
  updateManifest,
} from './slack-api.ts'
import { withConfigToken } from './slack-config.ts'
import { UserError } from './user-error.ts'

export type Provision = {
  readonly deps: Pick<CliDeps, 'fetch'>
  readonly home: KurumiHome
  readonly run: Run
  readonly agent: string
  /** 各手順を始める前に、その名前で呼ぶ。失敗した手順を知るために使う */
  readonly onStep?: (name: string) => void
}

/** 各手順は、やり直しても同じ結果になる。返した 1 行は、利用者に見せる */
export type Step<C> = {
  readonly name: string
  readonly run: (c: C) => Promise<string | undefined>
}

export const runSteps = async <C extends Pick<Provision, 'onStep'>>(
  steps: readonly Step<C>[],
  c: C,
  out: (line: string) => void,
) => {
  for (const step of steps) {
    c.onStep?.(step.name)
    const line = await step.run(c)
    if (line !== undefined) out(line)
  }
}

const connectionNameOf = (agent: string) => `slack-${agent}`

export type AppProvision = Provision & {
  readonly appName: string
  readonly icon: Buffer | undefined
}

/** 記録のある app への呼び出しは、app がある workspace の設定トークンだけで行う */
const withAppToken = <A>(
  { deps, run }: Pick<Provision, 'deps' | 'run'>,
  app: SlackApp,
  use: (accessToken: string) => Promise<A>,
) =>
  withConfigToken(run, deps.fetch, use, {
    teamId: app.teamId,
    what: `the Slack app ${app.appId} of agent ${app.agent}`,
  })

/** 作る前に決めた Connection の名前と id を、記録が持つ。記録は 1 つ目の手順が必ず書く */
const recordOf = async (run: Run, agent: string): Promise<SlackApp> => {
  const record = await run(findSlackApp({ agent }))
  if (!record) throw new Error(`no Slack app is recorded for agent ${agent}`)
  return record
}

// 文書に無い API が、使えなくなったときの断り方。
const privateApiRefused = new Set([
  'unknown_method',
  'method_deprecated',
  'not_allowed',
  'not_allowed_token_type',
  'access_denied',
])

const appGone = new Set(['no_permission', 'app_not_found'])

const privateApiMessage = (e: SlackApiError, app: SlackApp) =>
  appGone.has(e.code)
    ? `Slack answered ${e.code} for the app ${app.appId}, which was recorded for agent ${app.agent}: it was deleted, or it belongs to another account. Drop the record and the agent with kurumi agent remove ${app.agent}, then create it again.`
    : privateApiRefused.has(e.code)
      ? [
          `Slack refused ${e.method} (${e.code}). It is not a documented API, so it may have changed.`,
          `The app ${app.appId} was created and recorded. Finish by hand:`,
          '  1. install the app in its Slack settings and add an app-level token with connections:write',
          `  2. kurumi connection add ${app.connectionName} --from slack-app`,
          `  3. kurumi agent set --agent ${app.agent} --slack-app ${app.connectionName}`,
          'To make an app in the browser instead, run kurumi slack config remove, then kurumi slack create-app prints the creation URL.',
        ].join('\n')
      : `Slack refused ${e.method} (${e.code}); run the same command again`

export const createAppSteps: readonly Step<AppProvision>[] = [
  {
    name: 'record',
    run: async ({ deps, run, agent, appName }) => {
      const existing = await run(findSlackApp({ agent }))
      if (existing) return `continuing with the Slack app ${existing.appId}`
      const connectionName = connectionNameOf(agent)
      if (await run(findConnection({ name: connectionName })))
        throw new UserError(
          `a connection named ${connectionName} already exists; remove it first: kurumi connection remove ${connectionName}`,
        )
      const { appId, team } = await withConfigToken(run, deps.fetch, async (token, teamId) => ({
        appId: await createApp(deps.fetch, token, slackManifest(appName)),
        team: teamId,
      }))
      // 同時に流した 2 つ目は、作った app を捨てて、1 つ目の記録で続ける。
      try {
        await run(
          recordSlackApp({
            appId,
            agent,
            teamId: team,
            connectionName,
            connectionId: randomUUID(),
          }),
        )
      } catch (e) {
        if (!(e instanceof AppRecordTaken)) throw e
        await withConfigToken(run, deps.fetch, (token) => deleteApp(deps.fetch, token, appId))
        return 'another run made the Slack app first; continuing with it'
      }
      return `created the Slack app ${appId} (${appName})`
    },
  },
  {
    name: 'connect',
    run: async (c) => {
      const { deps, run, agent } = c
      const app = await recordOf(run, agent)
      if (await run(findConnection({ id: app.connectionId })))
        return `kept the connection ${app.connectionName}`
      const bot = slackManifest(app.agent).oauth_config.scopes.bot
      const { botToken, appToken } = await withAppToken(c, app, (token) =>
        installApp(deps.fetch, token, app.appId, bot),
      ).catch((e: unknown) => {
        if (e instanceof SlackApiError) throw new UserError(privateApiMessage(e, app))
        throw e
      })
      const candidate = findCandidate('slack-app')
      if (!candidate) throw new Error('the slack-app candidate is missing')
      const credential = credentialOf(candidate, [appToken, botToken])
      const account = await verifiedAccount(
        candidate.verify,
        candidate.destinations,
        credential,
        deps.fetch,
      )
      await run(
        addConnection(
          {
            id: app.connectionId,
            name: app.connectionName,
            service: candidate.service,
            account,
            model: candidate.model,
            destinations: candidate.destinations,
            routes: candidate.routes,
            verify: candidate.verify,
          },
          credential,
        ).pipe(
          Effect.catchTag('NameTaken', () =>
            Effect.fail(new UserError(`a connection named ${app.connectionName} already exists`)),
          ),
        ),
      )
      return `installed the app and added the connection ${app.connectionName}`
    },
  },
  {
    name: 'link',
    run: async ({ home, run, agent }) => {
      const app = await recordOf(run, agent)
      const connection = await run(findConnection({ id: app.connectionId }))
      if (!connection) throw new Error(`the connection ${app.connectionName} is missing`)
      const { channels } = await readSettings(home.path)
      if (channels.some((c) => c.agent === agent && c.connectionId === connection.id))
        return undefined
      await withDb(home.path, setChannel(agent, connection.id))
      return `linked agent ${agent} to ${app.connectionName}`
    },
  },
  {
    name: 'icon',
    run: async (c) => {
      const { deps, run, agent, icon } = c
      if (icon === undefined) return undefined
      const app = await recordOf(run, agent)
      try {
        await withAppToken(c, app, (token) => setIcon(deps.fetch, token, app.appId, icon))
        return 'set the icon'
      } catch (e) {
        return `warning: could not set the icon (${e instanceof Error ? e.message : String(e)}); set it in the Slack app settings`
      }
    },
  },
]

/** 作るのは、Agent に Slack の app がまだ無いとき、または記録が残る作りかけのときだけ */
export const createSlackApp = async (c: AppProvision, out: (line: string) => void) => {
  const { home, run, agent } = c
  const settings = await readSettings(home.path)
  if (!settings.agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent}; make it first: kurumi agent create ${agent}`)
  const record = await run(findSlackApp({ agent }))
  const connection = record && (await run(findConnection({ id: record.connectionId })))
  const channel = settings.channels.find((ch) => ch.agent === agent)
  if (channel && channel.connectionId !== connection?.id)
    throw new UserError(
      `agent ${agent} already has a Slack app; free it first: kurumi agent set --agent ${agent} --no-slack-app`,
    )
  if (channel && c.icon === undefined) {
    out(`agent ${agent} already has the Slack app ${record?.appId}`)
    return
  }
  await runSteps(createAppSteps, c, out)
}

export const removeSteps: readonly Step<Provision>[] = [
  {
    name: 'stop',
    run: async ({ home, agent }) => {
      if (!(await readSettings(home.path)).agents.some((a) => a.name === agent)) return undefined
      await withDb(home.path, addControlRequest({ kind: 'stop', agent }))
      return `asked to stop the turns of agent ${agent}`
    },
  },
  {
    name: 'slack-app',
    run: async (c) => {
      const { deps, run, agent } = c
      const app = await run(findSlackApp({ agent }))
      if (!app) return undefined
      const done = await withAppToken(c, app, (token) => deleteApp(deps.fetch, token, app.appId))
      if (done === 'deleted') return `deleted the Slack app ${app.appId}`
      if (done === 'refused' && (await botTokenWorks(c, app)))
        throw new UserError(
          `Slack answered no_permission for the app ${app.appId}, but the bot token of ${app.connectionName} still works, so the app is alive and belongs to another account; nothing was removed`,
        )
      return `the Slack app ${app.appId} was already gone`
    },
  },
  {
    name: 'connection',
    run: async ({ run, agent }) => {
      const app = await run(findSlackApp({ agent }))
      if (!app) return undefined
      return (await run(removeConnectionById(app.connectionId)))
        ? `removed the connection ${app.connectionName}`
        : undefined
    },
  },
  {
    name: 'record',
    run: async ({ run, agent }) => {
      await run(removeSlackApp(agent))
      return undefined
    },
  },
  {
    name: 'rows',
    run: async ({ home, agent }) => {
      await withDb(home.path, deleteAgentRows(agent).pipe(Effect.andThen(removeAgent(agent))))
      return `removed the rows of agent ${agent}`
    },
  },
]

const botTokenOf = async (run: Run, app: SlackApp) =>
  (
    await run(
      readCredential(app.connectionId).pipe(
        Effect.catchTag('ConnectionUnavailable', () => Effect.succeed(null)),
      ),
    )
  )?.botToken

/** 記録の Connection が残っていて、その bot のトークンがまだ通るか */
const botTokenWorks = async ({ deps, run }: Provision, app: SlackApp) => {
  const botToken = await botTokenOf(run, app)
  return botToken !== undefined && (await tokenWorks(deps.fetch, botToken))
}

/** 消せるのは、Agent の行があるか、記録が残る消しかけのとき。流し直すと、残りを進める */
export const removeSlackAgent = async (c: Provision, out: (line: string) => void) => {
  const { home, run, agent } = c
  const settings = await readSettings(home.path)
  const exists = settings.agents.some((a) => a.name === agent)
  const record = await run(findSlackApp({ agent }))
  if (!exists && !record) throw new UserError(`no agent named ${agent}`)
  if (record && (await run(openSlackConfig)) === undefined)
    throw new UserError(
      `agent ${agent} has the Slack app ${record.appId}, which Kurumi made and deletes with it; give the token again first: kurumi slack config set`,
    )
  const channel = settings.channels.find((ch) => ch.agent === agent)
  if (exists && !record && channel && (await run(findConnection({ id: channel.connectionId }))))
    out('keeping its Slack app and connection, which were not made by Kurumi')
  await runSteps(removeSteps, c, out)
}

/**
 * Kurumi が作った app（`slack_apps` に記録のある app）の manifest に、Agent を作るショートカットと `commands` の scope と、bot が加わった出来事の購読を足し、bot のトークンに `commands` が無い app は入れ直す。bot のトークンは変わらない。
 * 入れ直すかを manifest でなくトークンで決めるのは、当て直しの後に入れ直しだけが失敗しても、流し直しで入れ直すため
 */
export const updateSlackApps = async (
  c: Pick<Provision, 'deps' | 'run'> & { readonly agent: string | undefined },
  out: (line: string) => void,
) => {
  const { deps, run, agent } = c
  const apps = (await run(listSlackApps)).filter((a) => agent === undefined || a.agent === agent)
  if (apps.length === 0)
    throw new UserError(
      agent === undefined
        ? 'no Slack app made by Kurumi is recorded'
        : `agent ${agent} has no Slack app that Kurumi made`,
    )
  let failed = 0
  for (const app of apps)
    try {
      const done = await withAppToken(c, app, async (token) => {
        const manifest = withShortcutAndJoinEvent(
          await exportManifest(deps.fetch, token, app.appId),
        )
        if (manifest !== undefined) await updateManifest(deps.fetch, token, app.appId, manifest)
        const botToken = await botTokenOf(run, app)
        // Connection の無い作りかけの app は、create-app の流し直しが全部の scope で入れる。
        if (botToken === undefined && (await run(findConnection({ id: app.connectionId }))))
          throw new UserError(
            `the connection ${app.connectionName} is not usable; resume it, then run the same command again`,
          )
        const reinstall =
          botToken !== undefined && !(await tokenScopes(deps.fetch, botToken)).includes('commands')
        if (reinstall)
          await installApp(
            deps.fetch,
            token,
            app.appId,
            slackManifest(app.agent).oauth_config.scopes.bot,
          )
        return manifest !== undefined || reinstall
      })
      out(
        done
          ? `updated the Slack app ${app.appId} of agent ${app.agent}`
          : `the Slack app ${app.appId} of agent ${app.agent} is up to date`,
      )
    } catch (e) {
      if (!(e instanceof SlackApiError || e instanceof UserError)) throw e
      failed += 1
      out(`agent ${app.agent}: ${e.message}`)
    }
  if (failed > 0) throw new UserError(`${failed} of ${apps.length} Slack apps were not updated`)
}
