import type { Attachment, Credential } from './model.ts'

const field = (credential: Credential | null, name: string) => {
  const value = credential?.[name]
  if (value === undefined) throw new Error(`the credential has no field ${name}`)
  return value
}

/** 付け方の header と replaces を落としてから付ける。attachment が null なら何も触らない */
export const attach = (
  headers: Headers,
  attachment: Attachment | null,
  credential: Credential | null,
): Headers => {
  if (attachment === null) return headers
  const out = new Headers(headers)
  if (attachment.kind === 'header') {
    for (const h of attachment.replaces ?? []) out.delete(h)
    out.set(
      attachment.header,
      attachment.format.replaceAll(/\{(\w+)\}/g, (_, name: string) => field(credential, name)),
    )
  } else
    out.set(
      'authorization',
      `Basic ${Buffer.from(`${attachment.username}:${field(credential, attachment.field)}`).toString('base64')}`,
    )
  return out
}
