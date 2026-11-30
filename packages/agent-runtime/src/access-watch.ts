import type { Access } from './store.ts'

const rank = (level: Access | undefined) => (level === undefined ? 0 : level === 'user' ? 1 : 2)

type Known = { readonly level: Access }

export const accessWatch = () => {
  const known = new Map<string, Known>()
  return {
    admit: (key: string, level: Access) => {
      if (rank(level) >= rank(known.get(key)?.level)) known.set(key, { level })
    },
    // 読みより後に通した受信の利用許可は読みより新しいので、表を読む前に写しを取り、それだけを比べて上書きする。
    begin: () => {
      const seen = new Map(known)
      return (current: ReadonlyMap<string, Access>) => {
        const lowered = [...seen]
          .filter(([key, entry]) => rank(current.get(key)) < rank(entry.level))
          .map(([key]) => key)
        for (const key of new Set([...seen.keys(), ...current.keys()])) {
          if (known.get(key) !== seen.get(key)) continue
          const level = current.get(key)
          if (level) known.set(key, { level })
          else known.delete(key)
        }
        return lowered
      }
    },
  }
}
