type Holder = {
  readonly controller: AbortController
  /** 合図を出した直後に、同じ同期の区間で呼ぶ。Run と Shell の停止を始めるだけで、終わりを待たない */
  readonly onRevoked: () => void
}

/**
 * 動いている Run と Shell（準備中を含む）を、Agent ごとに持つ。
 * 取り消す操作は、保管への commit と合図を同じ同期の区間で行うので、Grant を読んだ Run と Shell は必ず合図を受けるか、新しい Grant を読む
 */
export const makeRevocations = () => {
  const holders = new Map<string, Set<Holder>>()

  const enroll = <A>(agentId: string, onRevoked: () => void, readGrants: () => A) => {
    const holder: Holder = { controller: new AbortController(), onRevoked }
    const mine = holders.get(agentId) ?? new Set<Holder>()
    mine.add(holder)
    holders.set(agentId, mine)
    return {
      signal: holder.controller.signal,
      grants: readGrants(),
      leave: () => {
        mine.delete(holder)
        if (mine.size === 0 && holders.get(agentId) === mine) holders.delete(agentId)
      },
    }
  }

  const revoking = <A>(affected: () => readonly string[], commit: () => A): A => {
    const agents = affected()
    const result = commit()
    for (const agent of agents)
      for (const holder of holders.get(agent) ?? []) {
        if (holder.controller.signal.aborted) continue
        holder.controller.abort()
        holder.onRevoked()
      }
    return result
  }

  /** 準備中を含め、Run か Shell が 1 つでもあるか */
  const hasLive = (agentId: string) => (holders.get(agentId)?.size ?? 0) > 0

  return { enroll, revoking, hasLive }
}

export type Revocations = ReturnType<typeof makeRevocations>
