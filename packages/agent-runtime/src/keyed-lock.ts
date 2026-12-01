import { Effect, Semaphore } from 'effect'

/** 鍵ごとに 1 本ずつ流す。持つ人も待つ人もいなくなった鍵は表から消すので、表は使っている鍵の数に収まる */
export const makeKeyedLock = () => {
  const entries = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>()
  return {
    withLock: <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = entries.get(key) ?? { lock: Semaphore.makeUnsafe(1), users: 0 }
          entries.set(key, entry)
          entry.users += 1
          return entry
        }),
        (entry) => entry.lock.withPermit(effect),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1
            if (entry.users === 0) entries.delete(key)
          }),
      ),
    size: () => entries.size,
  }
}
