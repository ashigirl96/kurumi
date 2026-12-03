import type { Access } from './store.ts'

const rank = (level: Access | undefined) => (level === undefined ? 0 : level === 'user' ? 1 : 2)

type Known = { readonly level: Access }

export const accessWatch = <Key = string>() => {
  const known = new Map<Key, Known>()
  const writtenAt = new Map<Key, number>()
  let clock = 0
  const write = (key: Key, level: Access | undefined) => {
    writtenAt.set(key, ++clock)
    if (level) known.set(key, { level })
    else known.delete(key)
  }
  return {
    lowered: (key: Key, level: Access) => rank(level) < rank(known.get(key)?.level),
    // 読んだ後に覚えた許可が変わっていれば、この読みは後の読みより古いかもしれないので、覚えずに読み直させる。
    read: () => {
      const at = clock
      return (key: Key, level: Access) => {
        if ((writtenAt.get(key) ?? 0) > at) return false
        write(key, level)
        return true
      }
    },
    // 読みより後に通した受信の利用許可は読みより新しいので、表を読む前に写しを取り、それだけを比べて上書きする。
    begin: () => {
      const seen = new Map(known)
      return (current: ReadonlyMap<Key, Access>) => {
        const lowered = [...seen]
          .filter(([key, entry]) => rank(current.get(key)) < rank(entry.level))
          .map(([key]) => key)
        for (const key of new Set([...seen.keys(), ...current.keys()]))
          if (known.get(key) === seen.get(key) && known.get(key)?.level !== current.get(key))
            write(key, current.get(key))
        return lowered
      }
    },
  }
}
