import type { Candidate } from '@kurumi/connections/candidates'
import type { Attachment, Connection, Credential } from '@kurumi/connections/model'
import { type VerifyFetch, VerifyFailed, verifyCredential } from '@kurumi/connections/verify'
import { defaultApiBase } from '@kurumi/slack-channel/deliver'

import { UserError } from './user-error.ts'

export const parseSecret = (lines: readonly string[]) => {
  const value = (lines[0] ?? '').trim()
  if (value === '') throw new UserError('the value is empty')
  if (/\p{Cc}/u.test(value)) throw new UserError('the value has a control character')
  return value
}

/** 候補の欄の数だけ読み、`prefix` を確かめる */
export const credentialOf = (candidate: Candidate, lines: readonly string[]): Credential =>
  Object.fromEntries(
    candidate.fields.map((f, i) => {
      const value = parseSecret(lines.slice(i, i + 1))
      if (f.prefix !== undefined && !value.startsWith(f.prefix))
        throw new UserError(`${f.name} must start with ${f.prefix}`)
      return [f.name, value]
    }),
  )

/** 確かめ方の無い候補のアカウントは null。提供元に断られたら何も返さず UserError にする */
export const verifiedAccount = async (
  verify: Candidate['verify'],
  destinations: Candidate['destinations'],
  credential: Credential,
  doFetch: VerifyFetch,
) => {
  if (verify === null) return null
  try {
    return await verifyCredential(verify, destinations, credential, doFetch)
  } catch (e) {
    if (e instanceof VerifyFailed) throw new UserError(e.message)
    throw e
  }
}

/** 同じアカウントの 2 つ目を断る候補（Slack の app）で、すでに登録された Connection があれば返す */
export const accountTaken = (
  candidate: Candidate,
  account: string | null,
  existing: readonly Connection[],
) =>
  candidate.uniqueAccount && account !== null
    ? existing.find((c) => c.service === candidate.service && c.account === account)
    : undefined

export const describeAttachment = (a: Attachment | null) =>
  a === null
    ? 'no credential'
    : a.kind === 'header'
      ? `header ${a.header}: ${a.format}`
      : `basic auth as ${a.username}`

export const describeCandidate = (c: Candidate) => [
  `candidate ${c.name}`,
  ...c.destinations.map(
    (d) => `  destination ${d.host}:${d.port}  ${describeAttachment(d.attach)}`,
  ),
  `  cli route: ${(c.routes.cli?.destinations ?? []).map((d) => `${d.host}:${d.port}`).join(', ') || '-'}`,
  `  verify: ${c.verify === null ? 'none' : c.verify.map((v) => `${v.method} ${v.host}${v.path}`).join(', ')}`,
]

/** 偽の Slack を使う開発の Host のために、確かめの要求の slack.com を `KURUMI_SLACK_API_BASE` に向ける */
export const routeSlack =
  (apiBase: string, doFetch: VerifyFetch): VerifyFetch =>
  (url, init) =>
    doFetch(
      apiBase !== defaultApiBase && url.startsWith(`${defaultApiBase}/`)
        ? `${apiBase}${url.slice(defaultApiBase.length)}`
        : url,
      init,
    )
