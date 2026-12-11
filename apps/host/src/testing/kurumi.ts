import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Request } from '@kurumi/host-api'
import { Context, Effect, Exit, Layer, Logger, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { Kurumi } from '../kurumi.ts'
import { type FakeSandbox, fakeSandbox } from './fake-sandbox.ts'

type Host = {
  readonly kurumi: Kurumi['Service']
  readonly home: string
  /** Run の fiber を中断し、Kurumi Home の DB を閉じる */
  readonly stop: Effect.Effect<void>
}

export type Harness = {
  readonly sandbox: FakeSandbox
  /** 試験の Kurumi Home。`open` に何も渡さないと、これを使う */
  readonly home: string
  /** 同じ Kurumi Home で開き直すことが、Host の再起動になる */
  readonly open: (home?: string) => Effect.Effect<Host, never, Scope.Scope>
  /** 今の Kurumi Home の中身を、書き込みの途中を挟まずに写す。kill -9 で落ちた Host が残すものと同じ */
  readonly crashImage: (home?: string) => string
  /** これまでに出た Warn と Error のログ */
  readonly warnings: () => readonly string[]
}

const warningText = (message: unknown) =>
  [message]
    .flat()
    .map((m) => (m instanceof Error ? m.message : String(m)))
    .join(' ')

/**
 * 同じプロセスで、偽の Agent Sandbox の上に Kurumi を開く。`expectWarnings` の各文字列は、Warn か Error のログに 1 度は出る。
 * それ以外の Warn と Error が出たら、試験は失敗する。`testClock` は時計を `TestClock` に替える
 */
export const kurumiTest = async (
  program: (t: Harness) => Effect.Effect<void, unknown, Scope.Scope>,
  {
    testClock = false,
    expectWarnings = [],
  }: { testClock?: boolean; expectWarnings?: string[] } = {},
) => {
  const warnings: string[] = []
  const collect = Logger.make(({ logLevel, message }) => {
    if (logLevel === 'Warn' || logLevel === 'Error') warnings.push(warningText(message))
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      if (testClock) yield* TestClock.setTime(Date.now())
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-test-')))),
        (d) => Effect.sync(() => rmSync(d, { recursive: true, force: true })),
      )
      const deniedHosts = join(dir, 'denied-hosts')
      writeFileSync(deniedHosts, '')
      const home = join(dir, 'home')
      mkdirSync(home, { mode: 0o700 })
      const sandbox = fakeSandbox()
      const open: Harness['open'] = (at = home) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const context = yield* Layer.build(
            Kurumi.layer(at, deniedHosts).pipe(Layer.provide(sandbox.layer)),
          ).pipe(Scope.provide(scope), Effect.orDie)
          const kurumi = Context.get(context, Kurumi)
          const stop = Scope.close(scope, Exit.void)
          yield* Effect.addFinalizer(() => stop)
          // 同じ Kurumi Home で起こし直すと Connection は残っていて、足し直しは断られるだけでよい
          yield* kurumi
            .addConnection({ template: 'anthropic', secret: 'sk-ant-oat-x' })
            .pipe(Effect.andThen(kurumi.addGrant({ connection: 'anthropic' })), Effect.ignore)
          return { kurumi, home: at, stop }
        })
      const crashImage = (from = home) => {
        const image = join(dir, `image-${crypto.randomUUID()}`)
        cpSync(from, image, { recursive: true })
        return image
      }
      yield* program({ sandbox, home, open, crashImage, warnings: () => warnings })
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(Logger.layer([collect]), testClock ? TestClock.layer() : Layer.empty),
      ),
    ),
  )
  for (const expected of expectWarnings)
    if (!warnings.some((w) => w.includes(expected)))
      throw new Error(`no warning mentions ${expected}: ${JSON.stringify(warnings)}`)
  const unexpected = warnings.filter((w) => !expectWarnings.some((e) => w.includes(e)))
  if (unexpected.length > 0) throw new Error(`unexpected warnings: ${JSON.stringify(unexpected)}`)
}

/** Host の状態が `done` を満たすまで、イベントループを回しながら読み直す。時計には頼らない */
export const until = <A, E>(read: Effect.Effect<A, E>, done: (a: A) => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 20_000; i++) {
      const a = yield* read
      if (done(a)) return a
      yield* i % 50 === 49
        ? Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
        : Effect.yieldNow
    }
    return yield* Effect.die(new Error('the Host never reached the expected state'))
  })

export const runIdOf = (m: Request) => {
  if (m.status._tag === 'pending') throw new Error('the message was not handed to a run')
  return m.status.runId
}

export const settled = (kurumi: Kurumi['Service'], id: string) =>
  until(
    kurumi.getRequest(id),
    (m) => m.status._tag === 'answered' || m.status._tag === 'unanswered',
  )

/** Run の記録が終わり、その Session の排他も外れるまで待つ。次の Run がもう始まっていてもよい */
export const finishedRun = (kurumi: Kurumi['Service'], id: string) =>
  Effect.gen(function* () {
    const run = yield* until(kurumi.getRun(id), (r) => r.status._tag !== 'running')
    yield* until(kurumi.getSession(run.sessionId), (d) => d.session.runningRunId !== id)
    return run
  })

/** 待っている仕事が無いことを確かめる前に、動ける fiber を全部走らせる。時間は進めない */
export const quiesce = Effect.promise(async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve))
})
