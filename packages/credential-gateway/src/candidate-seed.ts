import { findCandidate } from '@kurumi/connections/candidates'
import type { Connection, Credential } from '@kurumi/connections/model'

import type { MemoryAssignment, MemorySeed } from './testing.ts'

type Values = { readonly model?: string; readonly github?: string }

/** 試験が、同梱の候補（`anthropic`・`github`）から作った Connection と、Agent への Assignment（CLI の Route 付き）で口を埋める */
export const candidateSeed = (agents: Readonly<Record<string, Values>>): MemorySeed => {
  const connections: Connection[] = []
  const credentials: Record<string, Credential> = {}
  const assignments: MemoryAssignment[] = []
  for (const [agent, values] of Object.entries(agents))
    for (const [kind, candidateName] of [
      ['model', 'anthropic'],
      ['github', 'github'],
    ] as const) {
      const value = values[kind]
      const candidate = findCandidate(candidateName)
      if (value === undefined || !candidate) continue
      const id = `${agent}-${kind}`
      connections.push({
        id,
        name: id,
        service: candidate.service,
        account: null,
        model: candidate.model,
        state: 'usable',
        destinations: candidate.destinations,
        routes: candidate.routes,
        verify: candidate.verify,
      })
      credentials[id] = { value }
      assignments.push({ agent, connectionId: id, cli: candidate.routes.cli?.destinations ?? [] })
    }
  return { connections, credentials, assignments }
}
