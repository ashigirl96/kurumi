import { findSlackApp, openSlackConfig } from '@kurumi/connections/slack-config'
import { listConnections } from '@kurumi/connections/store'
import { addAssignment, listAssignments } from '@kurumi/settings/assignment'
import { SettingsDb, ensureAgent, updateAgent } from '@kurumi/settings/store'
import { Effect } from 'effect'

import { ensureAgentDir, readSettings, withDb } from './home-db.ts'
import { type AppProvision, createSlackApp } from './slack-provision.ts'
import { UserError } from './user-error.ts'

export type AgentCreation = Omit<AppProvision, 'appName'> & {
  readonly from: string
  readonly noSlackApp: boolean
}

/**
 * Agent の行と、Slack の app を作る。CLI の `agent create` と、Host の Slack のショートカットが、この 1 つを呼ぶ。
 * 流し直すと、Agent の行があって Slack の app が結ばれていなければ、Slack の部分だけを続ける。
 * 返すのは、Slack の app を作ったか。
 */
export const createAgent = async (c: AgentCreation, out: (line: string) => void) => {
  const { home, run, agent: name, from, noSlackApp } = c
  const settings = await readSettings(home.path)
  const existing = settings.agents.some((a) => a.name === name)
  const wantsApp = !noSlackApp && (await run(openSlackConfig)) !== undefined
  if (existing && (!wantsApp || settings.channels.some((ch) => ch.agent === name)))
    throw new UserError(`agent ${name} already exists`)
  const leftover = !existing && (await run(findSlackApp({ agent: name })))
  if (leftover)
    throw new UserError(
      `agent ${name} has the record of the Slack app ${leftover.appId} from a removal that did not finish; finish it first: kurumi agent remove ${name} --yes`,
    )
  if (!existing) {
    c.onStep?.('agent')
    const source = settings.agents.find((a) => a.name === from)
    if (!source) throw new UserError(`no agent named ${from}`)
    const models = new Set((await run(listConnections)).filter((m) => m.model).map((m) => m.id))
    const copied = (await withDb(home.path, listAssignments)).filter(
      (a) => a.agent === from && models.has(a.connectionId),
    )
    ensureAgentDir(home.path, name)
    // 1 つのトランザクションなので、作りかけの Agent（モデルの Assignment の無い Agent）は残らない。
    await withDb(
      home.path,
      Effect.gen(function* () {
        const db = yield* SettingsDb
        yield* db.transaction(() =>
          Effect.gen(function* () {
            yield* ensureAgent(name)
            yield* updateAgent(name, {
              ...(source.model !== null && { model: source.model }),
              ...(source.gitName !== null && { gitName: source.gitName }),
              ...(source.gitEmail !== null && { gitEmail: source.gitEmail }),
            })
            for (const a of copied)
              yield* addAssignment({
                agent: name,
                connectionId: a.connectionId,
                defaultDecision: a.defaultDecision,
                cli: a.cli,
              })
          }),
        )
      }),
    )
    out(`created agent ${name} from ${from}`)
  }
  if (wantsApp) await createSlackApp({ ...c, appName: name }, out)
  else if (!noSlackApp)
    out(
      `no Slack app was made, because there is no Slack App Configuration Token; run kurumi slack config set, then kurumi slack create-app --agent ${name}`,
    )
  return wantsApp
}
