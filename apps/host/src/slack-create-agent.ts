import { nameRule } from '@kurumi/connections/names'
import { openSlackConfig } from '@kurumi/connections/slack-config'
import type { VerifyFetch } from '@kurumi/connections/verify'
import { createAgent } from '@kurumi/home/agent-create'
import type { Run } from '@kurumi/home/connection-store'
import { readSettings } from '@kurumi/home/db'
import type { KurumiHome } from '@kurumi/home/home'
import {
  type CreateAgentOpen,
  type CreateAgentPort,
  type CreateAgentSubmit,
  createAgentView,
  fromBlock,
  nameBlock,
  noticeView,
} from '@kurumi/slack-channel/create-agent'
import { callSlack } from '@kurumi/slack-channel/deliver'
import { Effect } from 'effect'

import type { RunningAgents } from './running-agents.ts'

export type CreateAgentOptions = {
  readonly apiBase: string
  readonly home: KurumiHome
  readonly run: Run
  readonly fetch: VerifyFetch
  /** `kurumi set --slack-user` の利用者。押下のたびに読む */
  readonly userId: Effect.Effect<string, Error>
  readonly running: RunningAgents
  readonly log: (entry: object) => void
}

/** モーダルの確定を確かめたもの。名前は規則に合い、まだ無く、写し元は在る */
type CreateAgentRequest = { readonly name: string; readonly from: string }

// 新しい Agent を、Host が数秒ごとの読み直しで動かし始めるまでの上限。
const startWaitMs = 60_000
const startPollMs = 250

const noToken =
  'Slack App Configuration Token が Kurumi Home にありません。手元で `kurumi slack config set` を流して置いてから、もう一度押してください。'

const refusal = 'このショートカットは、Kurumi の利用者だけが使えます。'

const errorsOn = (block: string, message: string) => ({ errors: { [block]: message } })

const parseRequest = (
  submit: CreateAgentSubmit,
  agents: readonly string[],
  creating: ReadonlySet<string>,
) => {
  const { name, from } = submit
  if (!nameRule.test(name))
    return errorsOn(nameBlock, '小文字・数字・単一のハイフンで書いてください（例: work）。')
  if (agents.includes(name) || creating.has(name))
    return errorsOn(nameBlock, `${name} は、もうあります。`)
  if (!agents.includes(from)) return errorsOn(fromBlock, `${from} という Agent はありません。`)
  return { request: { name, from } satisfies CreateAgentRequest }
}

const resumeCommand = ({ name, from }: CreateAgentRequest, step: string) =>
  `kurumi agent create ${name}${step === 'agent' ? ` --from ${from}` : ''}`

/**
 * Slack のショートカットから Agent を作る。Host の中で、`kurumi agent create` と同じ手順（`createAgent`）を流す。
 * 押した人が利用者でなければ、何も作らない。Slack への返事（3 秒）の後に作り、結果は DM で伝える。
 */
export const makeSlackCreateAgent = (options: CreateAgentOptions): CreateAgentPort => {
  const { apiBase, home, run, running } = options
  const creating = new Set<string>()
  const noteFailure = (what: string) => (e: Error) =>
    Effect.sync(() =>
      options.log({ event: 'create-agent-failed', detail: `${what}: ${e.message}` }),
    )

  const slack = (agent: string, method: string, body: Record<string, unknown>) => {
    const token = running.get(agent)?.slack.botToken
    return token === undefined
      ? Effect.fail(new Error(`agent ${agent} is not running`))
      : Effect.flatMap(token, (t) => callSlack(apiBase, method, t, body))
  }
  const dm = (agent: string, text: string) =>
    Effect.flatMap(options.userId, (channel) =>
      slack(agent, 'chat.postMessage', {
        channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
      }),
    )

  const hasConfigToken = Effect.tryPromise({
    try: async () => (await run(openSlackConfig)) !== undefined,
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })
  const agentNames = Effect.tryPromise({
    try: async () => (await readSettings(home.path)).agents.map((a) => a.name),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })

  const open = (press: CreateAgentOpen, via: string) => {
    const show = (view: object) =>
      slack(via, 'views.open', { trigger_id: press.triggerId, view }).pipe(Effect.asVoid)
    return Effect.gen(function* () {
      if (press.user !== (yield* options.userId)) return yield* show(noticeView(refusal))
      if (!(yield* hasConfigToken)) return yield* show(noticeView(noToken))
      return yield* show(createAgentView(yield* agentNames, via))
    }).pipe(Effect.catch(noteFailure('open')))
  }

  const waitRunning = (name: string) =>
    Effect.gen(function* () {
      for (let waited = 0; waited < startWaitMs; waited += startPollMs) {
        if (running.has(name)) return true
        yield* Effect.sleep(startPollMs)
      }
      return false
    })

  const provision = (request: CreateAgentRequest, via: string) =>
    Effect.gen(function* () {
      let step = 'agent'
      const made = yield* Effect.tryPromise({
        try: () =>
          createAgent(
            {
              deps: { fetch: options.fetch },
              home,
              run,
              agent: request.name,
              from: request.from,
              icon: undefined,
              noSlackApp: false,
              onStep: (name) => void (step = name),
            },
            () => {},
          ),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }).pipe(Effect.result)
      if (made._tag === 'Failure') {
        options.log({
          event: 'create-agent-failed',
          agent: request.name,
          step,
          detail: made.failure.message,
        })
        return yield* dm(
          via,
          `Agent \`${request.name}\` の作成が、手順 \`${step}\` で止まりました。\n\`\`\`${made.failure.message.slice(0, 1000)}\`\`\`\n手元で \`${resumeCommand(request, step)}\` を流すと、続きから進みます。`,
        )
      }
      if (!made.success)
        return yield* dm(
          via,
          `Agent \`${request.name}\` は作りましたが、${noToken} 続きは \`kurumi slack create-app --agent ${request.name}\` です。`,
        )
      if (!(yield* waitRunning(request.name)))
        return yield* dm(
          via,
          `Agent \`${request.name}\` を作りましたが、Host がまだ動かしていません。Host のログの \`agent-rejected\` の行に理由が出ます。`,
        )
      // 新しい bot から送るので、利用者は、その bot の DM に話しかけられる。
      return yield* dm(
        request.name,
        `Agent \`${request.name}\` を作りました（写し元は ${request.from}）。この DM で話しかけてください。`,
      ).pipe(
        Effect.catch((e) =>
          dm(
            via,
            `Agent \`${request.name}\` を作りましたが、その bot から DM を送れませんでした（${e.message}）。`,
          ),
        ),
      )
    }).pipe(
      Effect.catch(noteFailure(`create ${request.name}`)),
      Effect.ensuring(Effect.sync(() => void creating.delete(request.name))),
    )

  const submit = (submitted: CreateAgentSubmit, via: string) =>
    Effect.gen(function* () {
      if (submitted.user !== (yield* options.userId)) return errorsOn(nameBlock, refusal)
      if (!(yield* hasConfigToken)) return errorsOn(nameBlock, noToken)
      const parsed = parseRequest(submitted, yield* agentNames, creating)
      if ('errors' in parsed) return parsed
      creating.add(parsed.request.name)
      yield* Effect.forkDetach(provision(parsed.request, via))
      return undefined
    }).pipe(
      Effect.catch((e) =>
        noteFailure('submit')(e).pipe(
          Effect.as(errorsOn(nameBlock, 'Host で失敗しました。もう一度試してください。')),
        ),
      ),
    )

  return { open, submit }
}
