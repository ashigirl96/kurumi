import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { Effect } from 'effect'

import { type OutboundAttachment, maxAttachmentBytes, safeFileName } from './attachments.ts'
import { CopyOutFailed, type Sandbox, type TurnSandbox } from './sandbox.ts'

/** 送るファイルの Host の置き場。`<uuid>/<名前>` を送信メッセージの行が参照し、届くか諦めるまで持つ */
export const outboxRoot = (agentDir: string) => join(agentDir, 'outbox')

/**
 * エージェントが名指したコンテナの中のパスの中身を、Host の置き場へ写す。
 * 失敗したら置き場を残さない。
 */
export const stageOutbound = (
  sandbox: Sandbox,
  turn: TurnSandbox,
  agentDir: string,
  containerPath: string,
): Effect.Effect<OutboundAttachment, CopyOutFailed> =>
  Effect.gen(function* () {
    if (!containerPath.startsWith('/'))
      return yield* new CopyOutFailed({ reason: 'パスは / から始まる絶対パスで渡してください' })
    const name = safeFileName(containerPath)
    const folder = crypto.randomUUID()
    const dir = join(outboxRoot(agentDir), folder)
    const dest = join(dir, name)
    yield* Effect.tryPromise({
      try: () => mkdir(dir, { recursive: true }),
      catch: (cause) => new CopyOutFailed({ reason: String(cause) }),
    })
    yield* sandbox.copyOut(turn, containerPath, dest, maxAttachmentBytes).pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: async () => (await stat(dest)).size,
          catch: (cause) => new CopyOutFailed({ reason: String(cause) }),
        }),
      ),
      // Slack は空のファイルを受け付けない。
      Effect.filterOrFail(
        (size) => size > 0,
        () => new CopyOutFailed({ reason: 'ファイルが空です' }),
      ),
      Effect.tapError(() => Effect.promise(() => rm(dir, { recursive: true, force: true }))),
    )
    return {
      name,
      type: Bun.file(name).type.split(';')[0] ?? 'application/octet-stream',
      staged: `${folder}/${name}`,
    }
  })

/** 置き場のフォルダごと消す。`staged` は Host が作った `<uuid>/<名前>` の形だけを扱う */
export const removeStaged = (agentDir: string, files: readonly OutboundAttachment[]) =>
  Promise.all(
    files.map(async (file) => {
      const folder = dirname(file.staged)
      if (folder !== '.')
        await rm(join(outboxRoot(agentDir), folder), { recursive: true, force: true })
    }),
  )

/** 届けるのを待つ行が参照しない置き場を消す。起動時に、前の Host が残した分を片付ける */
export const sweepOutbox = async (agentDir: string, live: ReadonlySet<string>) => {
  const root = outboxRoot(agentDir)
  const folders = await readdir(root).catch(() => [])
  await Promise.all(
    folders
      .filter((folder) => !live.has(folder))
      .map((folder) => rm(join(root, folder), { recursive: true, force: true })),
  )
}
