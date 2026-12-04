import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { Effect } from 'effect'

import { type SessionKey, sessionPaths } from './paths.ts'
import type { BranchSpec, ConversationId } from './schema.ts'

export const newSessionRow = (conversationId: ConversationId, branch?: BranchSpec) =>
  ({
    id: crypto.randomUUID(),
    conversationId,
    status: 'active',
    ...(branch === undefined ? {} : { branch }),
  }) as const

// 中断で promise を置き去りにすると、止めた後や置き場所を消した後にディレクトリが作られるので、作り終えるまで中断を待たせる。
export const makeSessionDirs = (agent: { readonly dir: string }, session: SessionKey) =>
  Effect.uninterruptible(
    Effect.promise(async () => {
      const dirs = sessionPaths(agent.dir, session)
      await mkdir(dirs.configDir, { recursive: true })
      await mkdir(dirs.workspaceDir, { recursive: true })
      await mkdir(dirs.homeDir, { recursive: true })
    }),
  )

// rm の再帰はリンクを lstat で見て消すだけで、先をたどらない。
export const removeSessionDir = (agent: { readonly dir: string }, session: SessionKey) =>
  Effect.promise(() =>
    rm(dirname(sessionPaths(agent.dir, session).configDir), { recursive: true, force: true }),
  )
