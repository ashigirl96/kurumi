import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { Effect } from 'effect'

import { type SessionKey, sessionPaths } from './paths.ts'
import type { ConversationId, ForkSpec } from './schema.ts'
import type { AgentConfig } from './turn.ts'

// 子の CLI の会話の id は先に決め、fork が済んだかを、その id の会話記録の中身で判定できるようにする。
export const newSessionRow = (conversationId: ConversationId, fork?: ForkSpec) =>
  ({
    id: crypto.randomUUID(),
    conversationId,
    status: 'active',
    ...(fork === undefined ? {} : { fork }),
    ...(fork !== undefined && 'atUuid' in fork ? { claudeSessionId: crypto.randomUUID() } : {}),
  }) as const

export const makeSessionDirs = (agent: AgentConfig, session: SessionKey) =>
  Effect.promise(async () => {
    const dirs = sessionPaths(agent.dir, session)
    await mkdir(dirs.configDir, { recursive: true })
    await mkdir(dirs.workspaceDir, { recursive: true })
    await mkdir(dirs.homeDir, { recursive: true })
  })

// rm の再帰はリンクを lstat で見て消すだけで、先をたどらない。
export const removeSessionDir = (agent: AgentConfig, session: SessionKey) =>
  Effect.promise(() =>
    rm(dirname(sessionPaths(agent.dir, session).configDir), { recursive: true, force: true }),
  )
