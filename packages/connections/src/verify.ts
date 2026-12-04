import { attach } from './attach.ts'
import type { Credential, Destination, VerifyStep } from './model.ts'

export type VerifyFetch = (
  url: string,
  init: {
    readonly method: string
    readonly headers: Headers
    readonly redirect: 'manual'
    readonly body?: string | FormData
  },
) => Promise<Response>

export class VerifyFailed extends Error {}

const fieldValue = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null ? Reflect.get(json, name) : undefined

/**
 * 提供元に問い合わせて Credential を確かめ、提供元が答えたアカウントを返す。
 * 確かめる宛先は `steps` が持つ。付け方は、step が持たなければ、同じ宛先の `destinations` のものを使う。
 */
export const verifyCredential = async (
  steps: readonly VerifyStep[],
  destinations: readonly Destination[],
  credential: Credential,
  doFetch: VerifyFetch = fetch,
): Promise<string | null> => {
  const account: string[] = []
  for (const step of steps) {
    const attachment =
      step.attach ??
      destinations.find((d) => d.host === step.host && d.port === step.port)?.attach ??
      null
    const headers = attach(
      new Headers({ accept: 'application/json', 'user-agent': 'kurumi' }),
      attachment,
      credential,
    )
    const url = `https://${step.host}${step.port === 443 ? '' : `:${step.port}`}${step.path}`
    const response = await doFetch(url, { method: step.method, headers, redirect: 'manual' }).catch(
      (e: unknown) => {
        throw new VerifyFailed(
          `could not reach ${step.host}: ${e instanceof Error ? e.message : String(e)}`,
        )
      },
    )
    if (!response.ok)
      throw new VerifyFailed(`${step.host} rejected the credential (status ${response.status})`)
    if (step.okField === undefined && step.account === undefined) continue
    const json: unknown = await response.json().catch(() => undefined)
    if (step.okField !== undefined && fieldValue(json, step.okField) !== true)
      throw new VerifyFailed(`${step.host} did not accept the credential`)
    for (const name of step.account ?? []) {
      const value = fieldValue(json, name)
      if (typeof value !== 'string' || value === '')
        throw new VerifyFailed(`${step.host} did not tell the account (${name})`)
      account.push(value)
    }
  }
  return account.length === 0 ? null : account.join('-')
}
