import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

import { Effect } from 'effect'

import type { KurumiConfig } from './config.ts'
import { failure } from './exit-codes.ts'

const execFileAsync = promisify(execFile)

// 端末から登録した値は 128 文字で切れており、それでは 1Password の認証が通らない。
const truncatedLength = 128

export const readServiceAccountToken = Effect.tryPromise({
  try: async () => {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password',
      '-s',
      'kurumi',
      '-a',
      'op-service-account',
      '-w',
    ])
    const token = stdout.trim()
    if (token.length <= truncatedLength) {
      throw new Error(`keychain token is ${token.length} characters, likely truncated`)
    }
    return token
  },
  catch: (e) =>
    failure(
      'keychain',
      e instanceof Error && e.message.startsWith('keychain token')
        ? e
        : 'cannot read kurumi/op-service-account from the login keychain',
    ),
})

const opBin = ['/opt/homebrew/bin/op', '/usr/local/bin/op'].find((p) => existsSync(p))

const readRef = (token: string, ref: string) =>
  Effect.tryPromise({
    try: async () => {
      if (opBin === undefined)
        throw new Error('op CLI not found in /opt/homebrew/bin or /usr/local/bin')
      const { stdout } = await execFileAsync(opBin, ['read', '--no-newline', ref], {
        env: { OP_SERVICE_ACCOUNT_TOKEN: token, PATH: '/usr/bin:/bin', HOME: homedir() },
      })
      return stdout
    },
    catch: (e) =>
      failure(
        'onePassword',
        e instanceof Error && e.message.startsWith('op CLI') ? e : `op read failed for ${ref}`,
      ),
  })

export type Secrets = { readonly [K in keyof KurumiConfig['secrets']]: string }

export const readSecrets = (token: string, refs: KurumiConfig['secrets']) =>
  Effect.all({
    modelToken: readRef(token, refs.modelToken),
    githubPat: readRef(token, refs.githubPat),
    slackAppToken: readRef(token, refs.slackAppToken),
    slackBotToken: readRef(token, refs.slackBotToken),
  })
