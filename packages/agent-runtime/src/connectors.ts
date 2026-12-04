import type { ConnectorRef } from '@kurumi/connections/model'
import { Effect, Scope } from 'effect'

import { type ConnectorProcess, type ConnectorSandbox, LineTooLong } from './connector-sandbox.ts'
import { FromSandbox, type WireFile } from './connector-wire.ts'

export type ConnectorLimits = {
  /** `ready` まで */
  readonly readyMs: number
  /** Connector が計算している時間。Host が要求を持っている間は数えない */
  readonly computeMs: number
}

const defaultLimits: ConnectorLimits = { readyMs: 15_000, computeMs: 60_000 }

export type ConnectorKey = {
  /** Turn と確認の持ち主が同じ表に載るので、種類を頭に付けた文字列で分ける（`turn:12`、`check:…`） */
  readonly owner: string
  readonly connectionId: string
  readonly connector: ConnectorRef
}

/** Host が Connector Sandbox に返す、1 つの要求の結果。`connector-wire.ts` の `WireReply` と同じ形 */
export type HostReply =
  | {
      readonly kind: 'response'
      readonly status: number
      readonly headers: readonly (readonly [string, string])[]
      readonly body64: string
    }
  | {
      readonly kind: 'refused'
      readonly refusal: { readonly kind: string; readonly message: string }
    }
  | { readonly kind: 'unknown' }

export type CallOutcome =
  | {
      readonly kind: 'done'
      readonly ok: true
      readonly value: unknown
      readonly files: readonly WireFile[]
    }
  | { readonly kind: 'done'; readonly ok: false; readonly error: string }
  /** 手順の違反、プロセスの終了、時間切れ。Connector Sandbox は捨てた。終わらなかった呼び出しを別の sandbox でやり直さない */
  | { readonly kind: 'sandbox-failed'; readonly reason: string }

export type Listed = Extract<FromSandbox, { t: 'listed' }>['actions']
export type Described = Omit<Extract<FromSandbox, { t: 'described' }>, 't'>

type Active = {
  readonly call: string
  seq: number
  /** Host が要求を持っている */
  handling: boolean
  readonly settle: (o: CallOutcome) => void
}

type Session = {
  readonly process: ConnectorProcess
  /** 1 つの sandbox では 1 回に 1 つの呼び出しだけを走らせる */
  tail: Promise<unknown>
  active: Active | undefined
  failed: string | undefined
  pending: ((m: FromSandbox) => boolean) | undefined
  /** 手順の違反を、起こした側が届ける */
  readonly fail: (reason: string) => void
}

const keyOf = (k: ConnectorKey) =>
  `${k.owner}\0${k.connectionId}\0${k.connector.name}\0${k.connector.origin === 'added' ? k.connector.digest : ''}`

/**
 * 持ち主 × Connection × Connector ごとの Connector Sandbox の表。最初の呼び出しで作り、持ち主の Scope が閉じると捨てる。
 * Docker は `ConnectorSandbox` の向こうにあり、この表は口の手順（`connector-wire.ts`）だけを知る。
 */
export const makeConnectors = (
  sandbox: ConnectorSandbox,
  limits: ConnectorLimits = defaultLimits,
) => {
  const table = new Map<string, Promise<Session>>()

  const create = async (key: ConnectorKey): Promise<Session> => {
    const process = sandbox.start({ connector: key.connector })
    const { promise: readied, resolve: ready } = Promise.withResolvers<void>()
    const session: Session = {
      process,
      tail: Promise.resolve(),
      active: undefined,
      failed: undefined,
      pending: undefined,
      fail: (reason) => {
        if (session.failed !== undefined) return
        session.failed = reason
        ready()
        table.delete(keyOf(key))
        const active = session.active
        // 呼び出しは、Connector Sandbox が消えてから返す
        void process.kill().then(() => active?.settle({ kind: 'sandbox-failed', reason }))
      },
    }
    void (async () => {
      let sawReady = false
      try {
        for await (const line of process.lines) {
          if (session.failed !== undefined) return
          let m: FromSandbox
          try {
            m = FromSandbox.parse(JSON.parse(line))
          } catch {
            return session.fail('a line is not part of the protocol')
          }
          if (!sawReady) {
            if (m.t !== 'ready') return session.fail('a line came before ready')
            sawReady = true
            ready()
          } else if (m.t === 'ready') return session.fail('ready came twice')
          else if (session.pending?.(m)) session.pending = undefined
          else if (m.t !== 'request' && m.t !== 'done')
            return session.fail('a line was not asked for')
          else if (!dispatch(session, m)) return
        }
      } catch (e) {
        if (e instanceof LineTooLong) return session.fail('a line is too long')
        throw e
      }
      session.fail('the process ended')
    })()
    void session.process.exited.then(() => session.fail('the process ended'))

    const timer = setTimeout(() => session.fail('no ready in time'), limits.readyMs)
    await readied.finally(() => clearTimeout(timer)).catch(() => {})
    return session
  }

  const dispatch = (
    session: Session,
    m: Extract<FromSandbox, { t: 'request' | 'done' }>,
  ): boolean => {
    const active = session.active
    if (active === undefined || m.call !== active.call) {
      session.fail('a line named a call that is not running')
      return false
    }
    if (m.t === 'done') {
      if (active.handling) {
        session.fail('done came while a request was open')
        return false
      }
      active.settle(
        m.ok
          ? { kind: 'done', ok: true, value: m.value, files: m.files }
          : { kind: 'done', ok: false, error: m.error },
      )
      return true
    }
    if (active.handling || m.seq !== active.seq + 1) {
      session.fail('a request came out of order')
      return false
    }
    active.seq = m.seq
    active.handling = true
    handlers.get(session)?.(m)
    return true
  }

  const handlers = new WeakMap<Session, (m: Extract<FromSandbox, { t: 'request' }>) => void>()

  const sessionFor = (key: ConnectorKey, scope: Scope.Scope) => {
    const k = keyOf(key)
    let found = table.get(k)
    if (!found) {
      found = create(key)
      table.set(k, found)
      void found.then((s) =>
        Effect.runPromise(
          Scope.addFinalizer(
            scope,
            Effect.promise(() => (s.fail('the turn ended'), s.process.kill())),
          ),
        ),
      )
    }
    return found
  }

  /** 同時の呼び出しは順に走らせる。結果が返るとき、Connector Sandbox は生きているか、捨てられている */
  const call = (
    key: ConnectorKey,
    scope: Scope.Scope,
    spec: {
      readonly id: string
      readonly input: unknown
    } & (
      | { readonly action: string; readonly files?: readonly WireFile[] }
      /** Action の名前の代わりに、本文を流す。Wake Check だけが使う */
      | { readonly script: string }
    ),
    request: (raw: unknown) => Promise<HostReply>,
  ): Promise<CallOutcome> =>
    sessionFor(key, scope).then((session) => {
      const run = async (): Promise<CallOutcome> => {
        if (session.failed !== undefined) return { kind: 'sandbox-failed', reason: session.failed }
        let timer: ReturnType<typeof setTimeout> | undefined
        const arm = () => {
          clearTimeout(timer)
          timer = setTimeout(() => session.fail('the connector took too long'), limits.computeMs)
        }
        return new Promise<CallOutcome>((resolve) => {
          const settle = (o: CallOutcome) => {
            clearTimeout(timer)
            session.active = undefined
            handlers.delete(session)
            resolve(o)
          }
          session.active = { call: spec.id, seq: 0, handling: false, settle }
          handlers.set(session, (m) => {
            clearTimeout(timer)
            request(m.request).then(
              (reply) => {
                const active = session.active
                if (session.failed !== undefined || active?.call !== spec.id) return
                active.handling = false
                session.process.send(
                  JSON.stringify({ t: 'reply', call: spec.id, seq: m.seq, reply }),
                )
                arm()
              },
              () => session.fail('the host could not answer a request'),
            )
          })
          arm()
          session.process.send(
            JSON.stringify(
              'script' in spec
                ? { t: 'run', call: spec.id, script: spec.script, input: spec.input ?? null }
                : {
                    t: 'call',
                    call: spec.id,
                    action: spec.action,
                    input: spec.input ?? null,
                    files: spec.files ?? [],
                  },
            ),
          )
        })
      }
      const next = session.tail.then(run, run)
      session.tail = next
      return next
    })

  const ask = <R>(
    key: ConnectorKey,
    scope: Scope.Scope,
    message: object,
    accept: (m: FromSandbox) => R | undefined,
  ): Promise<R | undefined> =>
    sessionFor(key, scope).then((session) => {
      const run = () =>
        new Promise<R | undefined>((resolve) => {
          if (session.failed !== undefined) return resolve(undefined)
          const timer = setTimeout(() => session.fail('no answer in time'), limits.computeMs)
          session.pending = (m) => {
            const answer = accept(m)
            if (answer === undefined) return false
            clearTimeout(timer)
            resolve(answer)
            return true
          }
          session.process.send(JSON.stringify(message))
          void session.process.exited.then(() => resolve(undefined))
        })
      const next = session.tail.then(run, run)
      session.tail = next
      return next
    })

  return {
    call,
    list: (key: ConnectorKey, scope: Scope.Scope): Promise<Listed | undefined> =>
      ask(key, scope, { t: 'list' }, (m) => (m.t === 'listed' ? m.actions : undefined)),
    describe: (
      key: ConnectorKey,
      scope: Scope.Scope,
      action: string,
    ): Promise<Described | undefined> =>
      ask(key, scope, { t: 'describe', action }, (m) =>
        m.t === 'described'
          ? { action: m.action, description: m.description, input: m.input, output: m.output }
          : undefined,
      ),
    /** 試験が、生きている Connector Sandbox の数を数える */
    get size() {
      return table.size
    },
  }
}

export type Connectors = ReturnType<typeof makeConnectors>
