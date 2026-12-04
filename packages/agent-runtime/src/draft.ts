import { Duration, Effect, Queue, Ref, Schedule, Semaphore } from 'effect'

export type DraftTarget = {
  readonly channel: string
  readonly agent: string
  readonly room: string
  readonly threadRoot?: string | undefined
}

/** チャンネルが書きかけの返事を出す手段 */
export type DraftPad = {
  /** 出した発言の id を返す */
  readonly post: (target: DraftTarget, text: string) => Effect.Effect<string, unknown>
  readonly edit: (target: DraftTarget, id: string, text: string) => Effect.Effect<void, unknown>
  readonly remove: (target: DraftTarget, id: string) => Effect.Effect<void, unknown>
}

export type DraftTiming = {
  // 短い前置きは、この間にツールの使用で消えれば Slack に出ない。
  readonly delay: Duration.Input
  readonly interval: Duration.Input
}

export type Draft = {
  readonly append: (text: string) => Effect.Effect<void>
  readonly retract: Effect.Effect<void>
  readonly reset: Effect.Effect<void>
  readonly take: Effect.Effect<string | undefined>
  readonly discard: (id: string) => Effect.Effect<void>
}

type DraftState =
  | { readonly _tag: 'Empty' }
  | { readonly _tag: 'Waiting'; readonly text: string; readonly since: number }
  | {
      readonly _tag: 'Shown'
      readonly id: string
      readonly text: string
      readonly shownText: string
    }
  | { readonly _tag: 'Taken' }
  // 時間切れの投稿も Slack には届いていることがあり、出し直すと 2 つ並ぶので、次の文まで出さない。
  | { readonly _tag: 'GaveUp' }

const empty: DraftState = { _tag: 'Empty' }

const apiTimeout = '10 seconds'
const failureBackoffFactor = 4

export const noDraft: Draft = {
  append: () => Effect.void,
  retract: Effect.void,
  reset: Effect.void,
  take: Effect.succeed(undefined),
  discard: () => Effect.void,
}

const appended = (state: DraftState, text: string): DraftState => {
  if (state._tag === 'Empty')
    return text.trim() === '' ? state : { _tag: 'Waiting', text, since: Date.now() }
  return state._tag === 'Taken' || state._tag === 'GaveUp'
    ? state
    : { ...state, text: state.text + text }
}

const bestEffort = <A>(what: string, effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.timeout(apiTimeout),
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((error) =>
      Effect.logWarning(`draft reply ${what} failed`, error).pipe(
        Effect.as({ ok: false as const }),
      ),
    ),
  )

export const makeDraft = (
  pad: DraftPad,
  target: DraftTarget,
  persist: (id: string | null) => Effect.Effect<void, unknown>,
  timing: DraftTiming,
) => {
  const removeShown = (id: string) =>
    bestEffort(
      'remove',
      pad
        .remove(target, id)
        .pipe(
          Effect.timeout(apiTimeout),
          Effect.retry({ schedule: Schedule.exponential('1 second'), times: 3 }),
        ),
    ).pipe(
      Effect.flatMap((removed) =>
        removed.ok ? bestEffort('persist', persist(null)) : Effect.void,
      ),
      Effect.asVoid,
    )
  return Effect.gen(function* () {
    const delayMs = Duration.toMillis(timing.delay)
    const intervalMs = Duration.toMillis(timing.interval)
    const state = yield* Ref.make<DraftState>(empty)
    const lock = yield* Semaphore.make(1)
    const wake = yield* Queue.sliding<void>(1)

    const post = Effect.gen(function* () {
      const current = yield* Ref.get(state)
      if (current._tag !== 'Waiting') return true
      const posted = yield* bestEffort('post', pad.post(target, current.text))
      if (!posted.ok) {
        yield* Ref.update(state, (latest): DraftState =>
          latest._tag === 'Waiting' ? { _tag: 'GaveUp' } : latest,
        )
        return false
      }
      yield* Ref.update(state, (latest): DraftState =>
        latest._tag === 'Waiting'
          ? { _tag: 'Shown', id: posted.value, text: latest.text, shownText: current.text }
          : latest,
      )
      yield* bestEffort('persist', persist(posted.value))
      return true
    })

    const edit = Effect.gen(function* () {
      const current = yield* Ref.get(state)
      if (current._tag !== 'Shown' || current.text === current.shownText) return true
      const edited = yield* bestEffort('edit', pad.edit(target, current.id, current.text))
      if (!edited.ok) return false
      yield* Ref.update(state, (latest): DraftState =>
        latest._tag === 'Shown' && latest.id === current.id
          ? { ...latest, shownText: current.text }
          : latest,
      )
      return true
    })

    const pump = Effect.gen(function* () {
      const current = yield* Ref.get(state)
      if (current._tag === 'Waiting' && current.since + delayMs > Date.now()) {
        yield* Effect.sleep(current.since + delayMs - Date.now())
      } else if (
        current._tag === 'Waiting' ||
        (current._tag === 'Shown' && current.text !== current.shownText)
      ) {
        const ok = yield* lock.withPermit(current._tag === 'Waiting' ? post : edit)
        yield* Effect.sleep(ok ? intervalMs : intervalMs * failureBackoffFactor)
      } else {
        yield* Queue.take(wake)
      }
    }).pipe(Effect.forever)

    // 後に足した finalizer が先に走るので、出している途中の書き込みを待ってから取り消し、その後で止める。
    yield* Effect.forkScoped(pump)

    const retractFrom = (keepTaken: boolean) =>
      lock.withPermit(
        Ref.modify(state, (current): readonly [DraftState, DraftState] =>
          keepTaken && current._tag === 'Taken' ? [current, current] : [current, empty],
        ).pipe(
          Effect.flatMap((previous) =>
            previous._tag === 'Shown' ? removeShown(previous.id) : Effect.void,
          ),
        ),
      )

    const retract = retractFrom(true)
    yield* Effect.addFinalizer(() => retract)

    return {
      append: (text) =>
        Ref.update(state, (current) => appended(current, text)).pipe(
          Effect.andThen(Queue.offer(wake, undefined)),
          Effect.asVoid,
        ),
      retract,
      reset: retractFrom(false),
      take: lock.withPermit(
        Ref.modify(state, (current): readonly [string | undefined, DraftState] => [
          current._tag === 'Shown' ? current.id : undefined,
          { _tag: 'Taken' },
        ]),
      ),
      discard: removeShown,
    } satisfies Draft
  })
}

export const removeDraft = (
  drafts: Readonly<Record<string, DraftPad>>,
  target: DraftTarget,
  id: string,
) => {
  const pad = drafts[target.channel]
  return pad
    ? pad.remove(target, id).pipe(
        Effect.timeout(apiTimeout),
        Effect.catch((error) => Effect.logWarning('draft reply remove failed', error)),
      )
    : Effect.void
}
