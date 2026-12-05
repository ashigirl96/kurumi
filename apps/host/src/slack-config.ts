import {
  type OpenedSlackConfig,
  claimConfigLease,
  configLeaseMs,
  finishConfigRotation,
  openSlackConfig,
  releaseConfigLease,
} from '@kurumi/connections/slack-config'
import type { VerifyFetch } from '@kurumi/connections/verify'

import type { Run } from './connection-store.ts'
import { SlackApiError, rotateConfig } from './slack-api.ts'
import { UserError } from './user-error.ts'

const waitStepMs = 25

// 別の呼び出しが回した後の古いトークンには、Slack は `invalid_auth` を返しうる。
const staleToken = new Set(['token_expired', 'invalid_auth'])

const noConfigToken = 'no Slack App Configuration Token; run: kurumi slack config set'

/**
 * 保管の設定トークンで use を呼ぶ。`token_expired` か `invalid_auth` なら作り直して、もう一度呼ぶ。
 * 作り直しは、貸し出しを取った 1 つの呼び出し（プロセスをまたぐ）だけが行い、取れなかった呼び出しは保管の新しい値を読み直す。
 * トランザクションを持ったまま通信しない。
 */
export const withConfigToken = async <A>(
  run: Run,
  doFetch: VerifyFetch,
  use: (accessToken: string, teamId: string) => Promise<A>,
  expectedTeam?: { readonly teamId: string; readonly what: string },
): Promise<A> => {
  const deadline = Date.now() + configLeaseMs + 30_000
  for (;;) {
    const held = await run(openSlackConfig)
    if (!held) throw new UserError(noConfigToken)
    if (expectedTeam && held.teamId !== expectedTeam.teamId)
      throw new UserError(
        `the stored Slack App Configuration Token is for workspace ${held.teamId}, but ${expectedTeam.what} is in workspace ${expectedTeam.teamId}; run: kurumi slack config set with a token for workspace ${expectedTeam.teamId}`,
      )
    try {
      return await use(held.accessToken, held.teamId)
    } catch (e) {
      if (!(e instanceof SlackApiError && staleToken.has(e.code))) throw e
      if (held.refreshToken === null) {
        if (e.code !== 'token_expired') throw e
        throw new UserError(
          'the Slack App Configuration Token has expired and has no refresh token; run: kurumi slack config set',
        )
      }
      if (Date.now() >= deadline) throw new UserError('timed out waiting for the token rotation')
      await rotate(run, doFetch, held, held.refreshToken)
    }
  }
}

const rotate = async (
  run: Run,
  doFetch: VerifyFetch,
  held: OpenedSlackConfig,
  refreshToken: string,
) => {
  const lease = await run(claimConfigLease(held.sealed, new Date()))
  if (lease === undefined) return Bun.sleep(waitStepMs)
  let fresh
  try {
    fresh = await rotateConfig(doFetch, refreshToken)
  } catch (e) {
    await run(releaseConfigLease(lease))
    if (e instanceof SlackApiError)
      throw new UserError(
        `Slack refused to rotate the Slack App Configuration Token (${e.code}); run: kurumi slack config set`,
      )
    throw e
  }
  const finished = await run(
    finishConfigRotation(lease, held.sealed, {
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken,
      expiresAt: fresh.expiresAt,
    }),
  )
  if (!finished)
    throw new UserError(
      'another run replaced the Slack App Configuration Token while it was being rotated, so the rotated pair was not stored; run: kurumi slack config set',
    )
}
