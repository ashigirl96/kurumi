import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

export type SessionKey = { readonly id: string }

const sharedPaths = (agentDir: string) => ({
  workspaceDir: join(agentDir, 'work'),
  homeDir: join(agentDir, 'home'),
})

export const sessionPaths = (agentDir: string, session: SessionKey) => ({
  configDir: join(agentDir, 'sessions', session.id, 'cfg'),
  ...sharedPaths(agentDir),
})

const removeIfEmpty = (dir: string) =>
  rmdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOTEMPTY') throw e
  })

/** 会話ごとだった `workspaces/<channel>/<conversation>/{work,home}` を、共有の作業場所と HOME の `conversations/<channel>/<conversation>` へ移す。 */
export const moveConversationDirs = async (agentDir: string) => {
  const legacy = join(agentDir, 'workspaces')
  if (!existsSync(legacy)) return
  const shared = sharedPaths(agentDir)
  for (const channel of await readdir(legacy)) {
    for (const conversation of await readdir(join(legacy, channel))) {
      const from = join(legacy, channel, conversation)
      for (const [kind, root] of [
        ['work', shared.workspaceDir],
        ['home', shared.homeDir],
      ] as const) {
        const to = join(root, 'conversations', channel, conversation)
        if (!existsSync(join(from, kind)) || existsSync(to)) continue
        await mkdir(join(root, 'conversations', channel), { recursive: true })
        await rename(join(from, kind), to)
      }
      await removeIfEmpty(from)
    }
    await removeIfEmpty(join(legacy, channel))
  }
  await removeIfEmpty(legacy)
}

/** 利用者が管理する設定の置き場所。Session と会話によらず Agent に 1 つ */
export const agentConfigDir = (agentDir: string) => join(agentDir, 'config')
