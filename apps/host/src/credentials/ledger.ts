import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

import { lock, lockSupported, release } from '../lock.ts'

const timestamps = {
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().optional(),
}

export const CredentialRecord = z.discriminatedUnion('kind', [
  z.object({ ...timestamps, kind: z.enum(['model', 'github']) }),
  z.object({ ...timestamps, kind: z.literal('slack'), teamId: z.string(), botId: z.string() }),
])
export type CredentialRecord = z.infer<typeof CredentialRecord>
export type CredentialKind = CredentialRecord['kind']

export const ledgerVersion = 1

const Version = z.object({ version: z.number().int().optional() })
const Ledger = z.object({ credentials: z.array(CredentialRecord) })

export const ledgerPath = (home: string) => join(home, 'credentials.json')

export const readLedger = (home: string): CredentialRecord[] => {
  let text: string
  try {
    text = readFileSync(ledgerPath(home), 'utf8')
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []
    throw e
  }
  const json: unknown = JSON.parse(text)
  const version = Version.parse(json).version ?? 1
  if (version > ledgerVersion)
    throw new Error(
      `${ledgerPath(home)} is version ${version}, but this Kurumi reads up to version ${ledgerVersion}`,
    )
  return Ledger.parse(json).credentials
}

export const writeLedger = (home: string, credentials: readonly CredentialRecord[]) => {
  const temp = `${ledgerPath(home)}.tmp`
  writeFileSync(temp, `${JSON.stringify({ version: ledgerVersion, credentials }, null, 2)}\n`, {
    mode: 0o600,
  })
  renameSync(temp, ledgerPath(home))
}

// shortcut: macOS 以外はロックを取らない。ホストは macOS でしか動かさないので、並べて流す使い方は想定しない。
export const locked = async <T>(home: string, fn: () => Promise<T>): Promise<T> => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!lockSupported) return fn()
  const fd = await lock(join(home, 'credentials.lock'))
  try {
    return await fn()
  } finally {
    release(fd)
  }
}
