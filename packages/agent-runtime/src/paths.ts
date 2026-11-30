import { join } from 'node:path'

const encodePathSegment = (segment: string) => encodeURIComponent(segment).replaceAll('.', '%2E')

export type SessionKey = {
  readonly id: string
  readonly channel: string
  readonly conversation: string
}

export const sessionPaths = (agentDir: string, session: SessionKey) => {
  // Session ごとに分けると /new のたびに clone し直しになり、エージェントごとにまとめると別の会話のターンが同時に書く。
  const conversationDir = join(
    agentDir,
    'workspaces',
    encodePathSegment(session.channel),
    encodePathSegment(session.conversation),
  )
  return {
    configDir: join(agentDir, 'sessions', session.id, 'cfg'),
    workspaceDir: join(conversationDir, 'work'),
    homeDir: join(conversationDir, 'home'),
  }
}

/** 利用者が管理する設定の置き場所。Session と会話によらず Agent に 1 つ */
export const agentConfigDir = (agentDir: string) => join(agentDir, 'config')
