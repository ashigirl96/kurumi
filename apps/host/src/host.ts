import type { ConnectorSandbox } from '@kurumi/agent-runtime/connector-sandbox'
import { type ConnectorLimits, makeConnectors } from '@kurumi/agent-runtime/connectors'
import type { ScheduleConfig } from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { TurnId } from '@kurumi/agent-runtime/schema'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { turnOrigin } from '@kurumi/agent-runtime/turn-origin'
import { ConnectionStore, findConnection, listConnections } from '@kurumi/connections/store'
import { makeApprovals } from '@kurumi/credential-gateway/approvals'
import { type CaFiles, ensureCa } from '@kurumi/credential-gateway/ca'
import { type UpstreamOverrides, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { preview } from '@kurumi/credential-gateway/pipeline'
import { listAssignments } from '@kurumi/settings/assignment'
import { SettingsDb } from '@kurumi/settings/store'
import { makeSlackApprovals } from '@kurumi/slack-channel/approval'
import { type Token, callSlack } from '@kurumi/slack-channel/deliver'
import { Duration, Effect, Layer, type Scope, Semaphore } from 'effect'

import { makeApprovalRules } from './approval-rules.ts'
import { routeSlack } from './candidate-input.ts'
import { makeCheckRunner } from './check-runner.ts'
import { type Run, storeLayer } from './connection-store.ts'
import { pinnedTree } from './connector-store.ts'
import { dbLayer } from './db.ts'
import { makeEntrance } from './entrance.ts'
import { type StartupFailure, failure } from './exit-codes.ts'
import { gatewayPorts } from './gateway-ports.ts'
import type { KurumiHome, Origin, Places } from './home.ts'
import { caDir, dbPath } from './paths.ts'
import type { RunningAgents } from './running-agents.ts'
import { serve } from './serve.ts'
import { makeSlackCreateAgent } from './slack-create-agent.ts'
import {
  checkAgentConnections,
  lockSlackApp,
  lockSlackApps,
  occurrenceSlotsOf,
  scheduleLimitsOf,
  slackUserOf,
  startupHead,
  wantedAgents,
} from './startup.ts'

/** 確認ごとにコンテナを起こすので、予定の回の確認と登録の前の試しを合わせて、同時に流す数を絞る */
const maxConcurrentChecks = 2

const mountOf = (mount: string | undefined) => (mount === undefined ? {} : { mount })

export type HostOptions = {
  readonly entry: { readonly origin: Origin; readonly places: Places; readonly homePath: string }
  /** `main.ts` は本物の Docker と中継を、試験の fixture は偽の Agent Sandbox を渡す */
  readonly sandbox: (wire: {
    readonly gatewayPort: number
    readonly ca: CaFiles
    readonly image: string
    readonly home: KurumiHome
    readonly connectorImage: string
  }) => Effect.Effect<
    { readonly sandbox: Sandbox; readonly connectors: ConnectorSandbox },
    StartupFailure,
    Scope.Scope
  >
  /** 試験だけが渡す。本番の入口（`main.ts`）は渡さない */
  readonly upstream?: UpstreamOverrides
  /** Connector の 1 つの要求の、送信から応答を読み切るまでの上限。試験だけが縮める */
  readonly callTimeoutMs?: number
  readonly connectorLimits?: ConnectorLimits
  /** 承認を待つ上限。既定は 15 分で、試験だけが縮める */
  readonly approvalTimeoutMs?: number
  /** 承認を待つ間に、Agent への状態の行を繰り返す間隔。既定は 30 秒で、試験だけが縮める */
  readonly heartbeatMs?: number
  /** 試験だけが縮める */
  readonly schedule?: ScheduleConfig
  readonly slackApiBase: string
  readonly log: (entry: object) => void
}

export const runHost = (options: HostOptions): Effect.Effect<never, StartupFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const { entry, log } = options
    const { settings, home, image, connectorImage } = yield* startupHead(entry)
    const ca = yield* ensureCa(caDir(home.path)).pipe(
      Effect.mapError((e) => failure('ca', e.cause)),
    )
    const databases = yield* Layer.build(dbLayer(dbPath(home.path), 'check')).pipe(
      Effect.mapError((e) => failure('config', e)),
    )
    const store = yield* Layer.build(storeLayer(home, entry.places, 'open')).pipe(
      Effect.mapError((e) => failure('credential', e)),
    )
    return yield* Effect.gen(function* () {
      yield* checkAgentConnections(settings)
      const locks = yield* lockSlackApps(entry.places, settings)
      const basePorts = yield* gatewayPorts
      const runtimeDb = yield* AgentRuntimeDb
      const settingsDb = yield* SettingsDb
      const connectionStore = yield* ConnectionStore
      const slackUser = slackUserOf(settingsDb)
      // 承認の依頼は、その Agent の Slack の app から利用者の DM に出す。値は使うたびに保管から読む
      const running: RunningAgents = new Map()
      const botToken = (agent: string): Token | undefined => running.get(agent)?.slack.botToken
      const slackApprovals = makeSlackApprovals({
        apiBase: options.slackApiBase,
        userId: slackUser,
        botToken,
        origin: (turnId) =>
          turnOrigin(TurnId(turnId)).pipe(Effect.provideService(AgentRuntimeDb, runtimeDb)),
        answer: (id, answer, by) => approvals.answer(id, answer, by),
        rules: makeApprovalRules({ settingsDb, connectionStore }),
        log: (e) => log({ ...e }),
      })
      const approvals = makeApprovals({
        view: slackApprovals.view,
        ...(options.approvalTimeoutMs !== undefined && {
          timeout: Duration.millis(options.approvalTimeoutMs),
        }),
      })
      // 広く許した Connection が、定義の変わった道具を呼ぶとき、利用者の DM に 1 度だけ知らせる（Host が動いている間）
      const told = new Set<string>()
      const ports = {
        ...basePorts,
        approvals: approvals.port,
        notices: {
          toolChanged: (n: {
            agent: string
            connection: { id: string; name: string }
            tool: string
            pinned: string | undefined
          }) => {
            // 確かめ直すと pinned が変わるので、その後の変化はまた知らせる
            const key = `${n.connection.id}\0${n.tool}\0${n.pinned ?? ''}`
            const token = botToken(n.agent)
            if (told.has(key) || token === undefined) return Effect.void
            told.add(key)
            return Effect.all([token, slackUser]).pipe(
              Effect.flatMap(([t, channel]) =>
                callSlack(options.slackApiBase, 'chat.postMessage', t, {
                  channel,
                  text: `Connection ${n.connection.name} の道具 ${n.tool} の定義が、確かめた後に変わっています。この Connection は広く許してあるので、止めずに通しました。確かめ直すまで、同じ知らせは出しません。\`kurumi connection route add ${n.connection.name} --mcp <URL>\` で確かめ直せます。`,
                  unfurl_links: false,
                  unfurl_media: false,
                }),
              ),
              Effect.catch(() => Effect.sync(() => void told.delete(key))),
            )
          },
        },
      }
      // 入口は Credential Gateway と一緒に起こすが、Connector Sandbox は Agent Sandbox と一緒に後から届く
      let connectorSandbox: ConnectorSandbox | undefined
      const connectors = makeConnectors(
        {
          // 動かす木は pin から引き、要約値が合わなければここで投げる
          start: (o) =>
            connectorSandbox!.start({ ...o, ...mountOf(pinnedTree(home.path, o.connector)) }),
          declare: (c, o) => connectorSandbox!.declare(c, o),
          fetch: (o) => connectorSandbox!.fetch(o),
        },
        options.connectorLimits,
      )
      const run: Run = (effect) =>
        Effect.runPromise(effect.pipe(Effect.provideService(ConnectionStore, connectionStore)))
      const asStores = <A, E>(e: Effect.Effect<A, E, ConnectionStore | SettingsDb>) =>
        Effect.runPromise(
          e.pipe(
            Effect.provideService(ConnectionStore, connectionStore),
            Effect.provideService(SettingsDb, settingsDb),
          ),
        )
      const assigned = (agent: string, name: string) =>
        asStores(
          Effect.gen(function* () {
            const connection = yield* findConnection({ name })
            if (!connection) return undefined
            const rows = yield* listAssignments
            return rows.some((r) => r.agent === agent && r.connectionId === connection.id)
              ? connection
              : undefined
          }),
        )
      const assignedAll = (agent: string) =>
        asStores(
          Effect.gen(function* () {
            const ids = new Set(
              (yield* listAssignments).filter((r) => r.agent === agent).map((r) => r.connectionId),
            )
            return (yield* listConnections).filter((c) => ids.has(c.id))
          }),
        )
      // 別のプロセスに置くと、ホストが死んだ後も古いトークンを通す。
      const gateway = yield* startCredentialGateway({
        port: 0,
        ca,
        ports,
        entrance: makeEntrance({
          connectors,
          assigned,
          verifyPin: (ref) => void pinnedTree(home.path, ref),
          assignedAll,
          preview: preview({ ports }),
          ...(options.heartbeatMs !== undefined && { heartbeatMs: options.heartbeatMs }),
        }),
        ...(options.callTimeoutMs !== undefined && { callTimeoutMs: options.callTimeoutMs }),
        ...options.upstream,
        log,
      }).pipe(Effect.orDie)
      const wired = yield* options.sandbox({
        gatewayPort: gateway.port,
        ca,
        image,
        home,
        connectorImage,
      })
      connectorSandbox = wired.connectors
      const sandbox = wired.sandbox
      const checkSlots = yield* Semaphore.make(maxConcurrentChecks)
      yield* serve({
        home: home.path,
        initial: { settings, locks },
        running,
        wanted: wantedAgents(home.path).pipe(
          Effect.provideService(SettingsDb, settingsDb),
          Effect.provideService(ConnectionStore, connectionStore),
        ),
        lock: (agent) =>
          lockSlackApp(entry.places, agent).pipe(
            Effect.provideService(ConnectionStore, connectionStore),
          ),
        slackUser,
        createAgent: makeSlackCreateAgent({
          apiBase: options.slackApiBase,
          home,
          run,
          fetch: routeSlack(options.slackApiBase, fetch),
          userId: slackUser,
          running,
          log,
        }),
        occurrenceSlots: occurrenceSlotsOf(settingsDb),
        scheduleLimits: scheduleLimitsOf(settingsDb),
        sandbox,
        credentialGateway: gateway,
        runCheck: makeCheckRunner({
          gateway,
          connectors,
          assigned,
          verifyPin: (ref) => void pinnedTree(home.path, ref),
        }),
        checkSlots,
        interact: slackApprovals.interact,
        ...(options.schedule && { schedule: options.schedule }),
        slackApiBase: options.slackApiBase,
        log,
      })
      return yield* Effect.never
    }).pipe(Effect.provideContext(databases), Effect.provideContext(store))
  })
