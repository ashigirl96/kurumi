import type { ImageAction } from '@kurumi/agent/image'
import { Deferred, Effect, Layer } from 'effect'

import {
  type AgentRun,
  AgentSandbox,
  type Prompt,
  type RunReport,
  type RunSetup,
  RunSetupError,
  SandboxUnavailable,
  type ShellRequest,
} from '../agent-sandbox/service.ts'
import { runTagHeader } from '../internal-api.ts'

type Interrupts = 'answer' | 'ignore' | 'cannot'

export type FakeRun = {
  readonly runId: string
  readonly sessionId: string
  readonly agentId: string
  /** 読んだ順と、まだ読んでいない順の Prompt。取り消された Prompt も読んでいない側に残る */
  readonly prompts: () => { readonly read: readonly Prompt[]; readonly unread: readonly Prompt[] }
  /** 列の先頭から `count` 個（省くと全部）の Prompt を読む。取り消された Prompt は読めない */
  readonly read: (count?: number) => void
  /** `ids` を省くと、読んで答えていない Prompt 全部に答える。読んでいない Prompt を `ids` に入れると throw する */
  readonly answer: (
    text: string,
    options?: { readonly ids?: readonly string[]; readonly error?: string },
  ) => void
  /** 読んでいない Prompt を残して Agent が落ちる */
  readonly crash: () => void
  /** 止める要求を受けたら終わる */
  readonly interrupted: Deferred.Deferred<void>
  /** `run` が始まってから読める */
  readonly setup: Effect.Effect<RunSetup>
  /** Agent が終わるときに残す再開の印。省くと `undefined` */
  readonly resume: (value: string) => void
  readonly remark: (
    text: string,
  ) => Effect.Effect<{ readonly status: number; readonly body: string }>
  /** この Run の名札を付けて、Internal API を呼ぶ */
  readonly internal: (
    method: string,
    path: string,
    body?: unknown,
  ) => Effect.Effect<{ readonly status: number; readonly body: string }>
}

export type FakeShell = {
  readonly request: ShellRequest
  readonly input: () => string
  readonly resizes: () => readonly (readonly [number, number])[]
  readonly print: (text: string) => void
  /** 入力の行 `exit N` でも終わる */
  readonly exit: (code: number) => void
  readonly released: Effect.Effect<void>
  readonly isReleased: () => boolean
}

export type ContainerHold = {
  /** 止めた呼び出しが来たら終わる */
  readonly arrived: Effect.Effect<void>
  readonly release: () => void
}

const unavailable = (cause: string) => new SandboxUnavailable({ cause: new Error(cause) })

/** 本物は、取り消された材料では Credential Gateway を起動せず、準備を失敗させる */
const refuseRevoked = (revoked: AbortSignal): Effect.Effect<void, RunSetupError> =>
  revoked.aborted
    ? Effect.fail(new RunSetupError('the Grants this was prepared with were revoked'))
    : Effect.void

export const fakeSandbox = () => {
  const started: FakeRun[] = []
  const startWaits = new Map<number, Deferred.Deferred<FakeRun>>()
  const shells: FakeShell[] = []
  const shellWaits = new Map<number, Deferred.Deferred<FakeShell>>()
  // Host が落ちた後の `unread` が答える元。1 つの偽物を使う限り、起こし直した Host も同じ答えを得る
  const readBySession = new Map<string, Set<string>>()
  const leftovers = new Map<string, { removable: boolean }>()
  const agentContainers = new Map<string, { agentId: string; removable: boolean }>()
  let down = false
  let interrupts: Interrupts = 'answer'
  let setupFailure: string | undefined
  let clearHold: { gate: Deferred.Deferred<void>; arrived: Deferred.Deferred<void> } | undefined
  let exitGate: Deferred.Deferred<void> | undefined
  let actionsGate: Deferred.Deferred<void> | undefined
  let imageActions: readonly ImageAction[] = []
  let shellHold: { gate: Deferred.Deferred<void>; arrived: Deferred.Deferred<void> } | undefined
  let runHold: { gate: Deferred.Deferred<void>; arrived: Deferred.Deferred<void> } | undefined

  const shellWaitFor = (index: number) =>
    shellWaits.get(index) ?? shellWaits.set(index, Deferred.makeUnsafe<FakeShell>()).get(index)!

  const shell = (request: ShellRequest) =>
    Effect.gen(function* () {
      const hold = shellHold
      if (hold !== undefined) {
        Deferred.doneUnsafe(hold.arrived, Effect.void)
        yield* Deferred.await(hold.gate)
      }
      yield* refuseRevoked(request.revoked)
      if (setupFailure !== undefined) return yield* Effect.fail(new RunSetupError(setupFailure))
      const exited = Deferred.makeUnsafe<number>()
      const released = Deferred.makeUnsafe<void>()
      const resizes: [number, number][] = []
      const decoder = new TextDecoder()
      let input = ''
      let line = ''
      const fake: FakeShell = {
        request,
        input: () => input,
        resizes: () => resizes,
        print: (text) => request.output(new TextEncoder().encode(text)),
        exit: (code) => void Deferred.doneUnsafe(exited, Effect.succeed(code)),
        released: Deferred.await(released),
        isReleased: () => Deferred.isDoneUnsafe(released),
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => Deferred.doneUnsafe(released, Effect.void)),
      )
      shells.push(fake)
      Deferred.doneUnsafe(shellWaitFor(shells.length - 1), Effect.succeed(fake))
      return {
        write: (bytes: Uint8Array) => {
          const text = decoder.decode(bytes)
          input += text
          request.output(bytes)
          line += text
          const done = /exit (\d+)\r?\n/.exec(line)
          if (done) fake.exit(Number(done[1]))
        },
        resize: (columns: number, rows: number) => void resizes.push([columns, rows]),
        exited: Deferred.await(exited),
      }
    })

  const waitFor = (index: number) =>
    startWaits.get(index) ?? startWaits.set(index, Deferred.makeUnsafe<FakeRun>()).get(index)!

  const start = (request: {
    readonly runId: string
    readonly sessionId: string
    readonly agentId: string
    readonly prompts: readonly Prompt[]
    readonly report: (report: RunReport) => void
  }): AgentRun => {
    const { runId, sessionId, agentId, report } = request
    const handed = [...request.prompts]
    const read = new Set<string>()
    const answered = new Set<string>()
    const dropped = new Set<string>()
    const queue = () => handed.filter((p) => !read.has(p.id) && !dropped.has(p.id))
    const done = Deferred.makeUnsafe<void, Error>()
    const interruptSeen = Deferred.makeUnsafe<void>()
    const setupSeen = Deferred.makeUnsafe<RunSetup>()
    let left: string | undefined
    let inputEnded = false
    let agentEnded = false
    let ignoring = false
    let preparing = false

    const settle = () => {
      if (inputEnded && !ignoring && queue().length === 0) Deferred.doneUnsafe(done, Effect.void)
    }
    const take = (count = Infinity) => {
      for (const p of queue().slice(0, count)) {
        read.add(p.id)
        const log = readBySession.get(sessionId) ?? new Set<string>()
        log.add(p.id)
        readBySession.set(sessionId, log)
      }
      settle()
    }

    const run: AgentRun['run'] = (setup) =>
      Effect.gen(function* () {
        const hold = runHold
        if (hold !== undefined) {
          preparing = true
          Deferred.doneUnsafe(hold.arrived, Effect.void)
          yield* Deferred.await(hold.gate)
          preparing = false
        }
        yield* refuseRevoked(setup.revoked).pipe(
          Effect.tapError(() => Effect.sync(() => void (agentEnded = true))),
        )
        if (setupFailure !== undefined) {
          agentEnded = true
          return yield* Effect.fail(new RunSetupError(setupFailure))
        }
        Deferred.doneUnsafe(setupSeen, Effect.succeed(setup))
        const exit = yield* Effect.exit(Deferred.await(done))
        agentEnded = true
        if (exitGate !== undefined) yield* Deferred.await(exitGate)
        return yield* exit
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (agentEnded = true))))

    const fake: FakeRun = {
      runId,
      sessionId,
      agentId,
      prompts: () => ({
        read: handed.filter((p) => read.has(p.id)),
        unread: handed.filter((p) => !read.has(p.id)),
      }),
      read: take,
      answer: (text, { ids, error } = {}) => {
        const targets =
          ids ?? handed.filter((p) => read.has(p.id) && !answered.has(p.id)).map((p) => p.id)
        for (const id of targets) {
          if (!read.has(id)) throw new Error(`the agent never read ${id}`)
          answered.add(id)
        }
        report({
          _tag: 'Reply',
          reply: { ok: error === undefined, error, text, answered: targets },
        })
      },
      crash: () => {
        agentEnded = true
        Deferred.doneUnsafe(done, Effect.fail(new Error('the agent crashed')))
      },
      interrupted: interruptSeen,
      setup: Deferred.await(setupSeen),
      resume: (value) => void (left = value),
      internal: (method, path, body) =>
        Effect.gen(function* () {
          const api = (yield* Deferred.await(setupSeen)).internalApi
          return yield* Effect.promise(async () => {
            const response = await fetch(`${api.url}${path}`, {
              method,
              headers: { [runTagHeader]: api.tag, 'content-type': 'application/json' },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            })
            return { status: response.status, body: await response.text() }
          })
        }),
      remark: (text) => fake.internal('POST', '/api/messages', { text }),
    }
    started.push(fake)
    Deferred.doneUnsafe(waitFor(started.length - 1), Effect.succeed(fake))

    return {
      send: (prompt) => {
        handed.push(prompt)
      },
      end: () => {
        inputEnded = true
        settle()
      },
      reading: () => !inputEnded && !agentEnded,
      interrupt: Effect.sync(() => {
        Deferred.doneUnsafe(interruptSeen, Effect.void)
        // 準備の途中には、止めるターンが無い。呼び手が準備の fiber を中断する
        if (preparing) return false
        if (interrupts === 'cannot') return false
        if (interrupts === 'ignore') ignoring = true
        else for (const p of queue()) dropped.add(p.id)
        return true
      }),
      run,
      outcome: Effect.sync(() => ({
        unread: new Set(handed.filter((p) => !read.has(p.id)).map((p) => p.id)),
        resume: left,
      })),
    }
  }

  const service = AgentSandbox.of({
    start,
    shell,
    leftovers: Effect.suspend(() =>
      down
        ? Effect.fail(unavailable('containers are down'))
        : Effect.succeed([...leftovers.keys()]),
    ),
    clear: (sessionId) =>
      Effect.gen(function* () {
        const hold = clearHold
        if (hold !== undefined) {
          Deferred.doneUnsafe(hold.arrived, Effect.void)
          yield* Deferred.await(hold.gate)
        }
        const targets = [...leftovers].filter(([id]) => sessionId === undefined || id === sessionId)
        if (down) yield* Effect.fail(unavailable('containers are down'))
        const strays = sessionId === undefined ? [...agentContainers] : []
        if (targets.some(([, l]) => !l.removable) || strays.some(([, c]) => !c.removable))
          yield* Effect.fail(unavailable('a container is stuck'))
        for (const [id] of targets) leftovers.delete(id)
        for (const [id] of strays) agentContainers.delete(id)
      }),
    clearAgent: (agentId) =>
      Effect.gen(function* () {
        const hold = clearHold
        if (hold !== undefined) {
          Deferred.doneUnsafe(hold.arrived, Effect.void)
          yield* Deferred.await(hold.gate)
        }
        if (down) yield* Effect.fail(unavailable('containers are down'))
        const mine = [...agentContainers].filter(([, c]) => c.agentId === agentId)
        for (const [id, c] of mine) if (c.removable) agentContainers.delete(id)
        if (mine.some(([, c]) => !c.removable))
          yield* Effect.fail(unavailable('a container is stuck'))
      }),
    shellLeftovers: (agentId) =>
      Effect.suspend(() =>
        down
          ? Effect.fail(unavailable('containers are down'))
          : Effect.succeed(
              [...agentContainers.values()].filter((c) => c.agentId === agentId).length,
            ),
      ),
    unread: (sessionId, ids) =>
      Effect.sync(() => new Set(ids.filter((id) => !readBySession.get(sessionId)?.has(id)))),
    actions: Effect.suspend(() =>
      actionsGate
        ? Deferred.await(actionsGate).pipe(Effect.as(imageActions))
        : Effect.succeed(imageActions),
    ),
  })

  return {
    layer: Layer.succeed(AgentSandbox, service),
    /** `index` 番目（0 から）に始まった Run。まだ始まっていなければ、始まるまで待つ */
    run: (index: number): Effect.Effect<FakeRun> => Deferred.await(waitFor(index)),
    runs: (): readonly FakeRun[] => [...started],
    shell: (index: number): Effect.Effect<FakeShell> => Deferred.await(shellWaitFor(index)),
    shells: (): readonly FakeShell[] => [...shells],
    /** この Session に残った Agent Sandbox を置く。`removable` になるまで、消す要求は失敗する */
    leftover: (sessionId: string, removable = false) =>
      void leftovers.set(sessionId, { removable }),
    /** この Agent の名札を持つ、Session の名札の無い（Shell の）Agent Sandbox を置く。`removable` になるまで、消す要求は失敗する */
    leftoverOfAgent: (agentId: string, removable = false) =>
      void agentContainers.set(crypto.randomUUID(), { agentId, removable }),
    /** `leftoverOfAgent` で置いたものを、消せるようにする */
    unstick: () => void agentContainers.forEach((c) => (c.removable = true)),
    /** 残った Agent Sandbox の問い合わせと、消す要求が失敗する */
    down: (isDown = true) => void (down = isDown),
    /** 以後の `clear` と `clearAgent` を `release` まで止める。止められるのは 1 つの呼び出しではなく、解くまでの全部 */
    holdClear: (): ContainerHold => {
      const hold = { gate: Deferred.makeUnsafe<void>(), arrived: Deferred.makeUnsafe<void>() }
      clearHold = hold
      return {
        arrived: Deferred.await(hold.arrived),
        release: () => {
          if (clearHold === hold) clearHold = undefined
          Deferred.doneUnsafe(hold.gate, Effect.void)
        },
      }
    },
    /** Agent が終わった後、Agent Sandbox を消し終えるまでの間を、`release` まで保つ */
    holdExit: () => {
      const gate = Deferred.makeUnsafe<void>()
      exitGate = gate
      return () => {
        if (exitGate === gate) exitGate = undefined
        Deferred.doneUnsafe(gate, Effect.void)
      }
    },
    /** イメージを作っている間のように、以後の Shell の準備を `release` まで止める */
    holdShells: (): ContainerHold => {
      const hold = { gate: Deferred.makeUnsafe<void>(), arrived: Deferred.makeUnsafe<void>() }
      shellHold = hold
      return {
        arrived: Deferred.await(hold.arrived),
        release: () => {
          if (shellHold === hold) shellHold = undefined
          Deferred.doneUnsafe(hold.gate, Effect.void)
        },
      }
    },
    /** イメージを作っている間のように、以後の Run の準備を `release` まで止める。解いた後、取り消された Run は準備に失敗する */
    holdRuns: (): ContainerHold => {
      const hold = { gate: Deferred.makeUnsafe<void>(), arrived: Deferred.makeUnsafe<void>() }
      runHold = hold
      return {
        arrived: Deferred.await(hold.arrived),
        release: () => {
          if (runHold === hold) runHold = undefined
          Deferred.doneUnsafe(hold.gate, Effect.void)
        },
      }
    },
    /** イメージを作っている間のように、Action の一覧を `release` まで返さない */
    holdActions: () => {
      const gate = Deferred.makeUnsafe<void>()
      actionsGate = gate
      return () => {
        if (actionsGate === gate) actionsGate = undefined
        Deferred.doneUnsafe(gate, Effect.void)
      }
    },
    /** 止める要求への答え方。既定は列を取り消して答える */
    interrupts: (mode: Interrupts) => void (interrupts = mode),
    /** イメージが持つ Action の一覧。Host が一覧を読む前に置く */
    actions: (list: readonly ImageAction[]) => void (imageActions = list),
    /** 以後の Run は、何も読む前に、この理由で準備に失敗する。`undefined` で戻す */
    failSetup: (reason: string | undefined) => void (setupFailure = reason),
  }
}

export type FakeSandbox = ReturnType<typeof fakeSandbox>
