import { randomUUID } from 'node:crypto'

import { listAgentCredentials } from '@kurumi/instance/store'

import { withInstanceDb } from '../instances.ts'
import { nameRule } from '../names.ts'
import { instanceNames } from '../paths.ts'
import type { Keychain } from './keychain.ts'
import {
  type CredentialKind,
  type CredentialRecord,
  locked,
  readLedger,
  writeLedger,
} from './ledger.ts'
import { UserError, parseValues, slackValue, verifySlack } from './values.ts'

export type CredentialEnv = { home: string; keychain: Keychain; slackApiBase: string }

const find = (records: readonly CredentialRecord[], name: string) => {
  const record = records.find((r) => r.name === name)
  if (!record) throw new UserError(`no credential named ${name}`)
  return record
}

const verified = async (env: CredentialEnv, kind: CredentialKind, stored: string) =>
  kind === 'slack' ? verifySlack(env.slackApiBase, slackValue(stored)) : undefined

const sameApp = (a: CredentialRecord, b: { teamId: string; botId: string }) =>
  a.kind === 'slack' && a.teamId === b.teamId && a.botId === b.botId

const newRecord = (
  base: Pick<CredentialRecord, 'id' | 'name' | 'createdAt' | 'updatedAt' | 'expiresAt'>,
  kind: CredentialKind,
  app: { teamId: string; botId: string } | undefined,
): CredentialRecord => {
  if (kind !== 'slack') return { ...base, kind }
  if (!app) throw new Error('a slack credential needs a verified app')
  return { ...base, kind, ...app }
}

export const addCredential = async (
  env: CredentialEnv,
  input: { name: string; kind: CredentialKind; expiresAt?: string; values: readonly string[] },
) => {
  if (!nameRule.test(input.name)) throw new UserError(`invalid name ${input.name}`)
  if (input.expiresAt !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.expiresAt))
    throw new UserError('--expires must be YYYY-MM-DD')
  const stored = parseValues(input.kind, input.values)
  const app = await verified(env, input.kind, stored)
  return locked(env.home, async () => {
    const records = readLedger(env.home)
    const existing = records.find((r) => r.name === input.name)
    if (existing) {
      // 前の登録が鍵束に書く前に止まった項目は、値を書いて完了させる。
      if (existing.kind !== input.kind || (await env.keychain.get(existing.id)) !== null)
        throw new UserError(`credential ${input.name} already exists`)
      if (app && !sameApp(existing, app))
        throw new UserError(`credential ${input.name} belongs to a different Slack app`)
      await env.keychain.set(existing.id, stored)
      return existing
    }
    const duplicate = app && records.find((r) => sameApp(r, app))
    if (duplicate) throw new UserError(`that Slack app is already registered as ${duplicate.name}`)
    const now = new Date().toISOString()
    const base = {
      id: randomUUID(),
      name: input.name,
      createdAt: now,
      updatedAt: now,
      ...(input.expiresAt && { expiresAt: input.expiresAt }),
    }
    const record = newRecord(base, input.kind, app)
    writeLedger(env.home, [...records, record])
    await env.keychain.set(record.id, stored)
    return record
  })
}

export const replaceCredential = async (
  env: CredentialEnv,
  name: string,
  values: readonly string[],
) => {
  const { kind } = find(readLedger(env.home), name)
  const stored = parseValues(kind, values)
  const app = await verified(env, kind, stored)
  return locked(env.home, async () => {
    const records = readLedger(env.home)
    const record = find(records, name)
    if (record.kind === 'slack' && app && !sameApp(record, app))
      throw new UserError('the new tokens belong to a different Slack app')
    await env.keychain.set(record.id, stored)
    const updated = { ...record, updatedAt: new Date().toISOString() }
    writeLedger(
      env.home,
      records.map((r) => (r.id === record.id ? updated : r)),
    )
    return updated
  })
}

export const removeCredential = (env: CredentialEnv, name: string) =>
  locked(env.home, async () => {
    const records = readLedger(env.home)
    const record = find(records, name)
    const uses: string[] = []
    // 開けない Instance の DB を飛ばすと、その Instance が次の起動で台帳に無い Credential を引いて止まる。
    for (const instance of instanceNames(env.home))
      for (const a of await withInstanceDb(env.home, instance, listAgentCredentials))
        if (a.credentialId === record.id) uses.push(`${instance} ${a.agent} ${a.purpose}`)
    if (uses.length > 0)
      throw new UserError(`credential ${name} is still assigned: ${uses.join(', ')}`)
    await env.keychain.delete(record.id)
    writeLedger(
      env.home,
      records.filter((r) => r.id !== record.id),
    )
  })

export const listCredentials = (env: CredentialEnv) =>
  Promise.all(
    readLedger(env.home).map(async (record) => ({
      record,
      status: (await env.keychain.get(record.id)) === null ? ('missing' as const) : ('ok' as const),
    })),
  )
