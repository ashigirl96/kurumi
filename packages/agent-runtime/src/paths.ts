import { join } from 'node:path'

export type SessionKey = { readonly id: string }

export const sessionPaths = (agentDir: string, session: SessionKey) => ({
  configDir: join(agentDir, 'sessions', session.id, 'cfg'),
  workspaceDir: join(agentDir, 'work'),
  homeDir: join(agentDir, 'home'),
})

export const attachmentsRoot = (agentDir: string) => join(agentDir, 'turn-attachments')

export const agentConfigDir = (agentDir: string) => join(agentDir, 'config')
