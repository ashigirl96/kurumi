import { z } from 'zod'

import anthropic from '../candidates/anthropic.json'
import github from '../candidates/github.json'
import slackApp from '../candidates/slack-app.json'
import type { Connection } from './model.ts'

const hostPort = z.object({ host: z.string(), port: z.number().int() })
const attachment = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('header'),
    header: z.string(),
    format: z.string(),
    replaces: z.array(z.string()).optional(),
  }),
  z.object({ kind: z.literal('basic'), username: z.string(), field: z.string() }),
])

const Candidate = z.object({
  name: z.string(),
  service: z.string(),
  model: z.boolean(),
  destinations: z.array(hostPort.extend({ attach: attachment.nullable() })),
  routes: z.object({ cli: z.object({ destinations: z.array(hostPort) }).optional() }),
  verify: z
    .array(
      hostPort.extend({
        method: z.enum(['GET', 'POST']),
        path: z.string(),
        attach: attachment.optional(),
        okField: z.string().optional(),
        account: z.array(z.string()).optional(),
      }),
    )
    .nullable(),
  fields: z.array(
    z.object({ name: z.string(), prompt: z.string(), prefix: z.string().optional() }),
  ),
  uniqueAccount: z.literal(true).optional(),
})

/** 同梱のデータ。`connection add --from <名前>` が見せ、利用者が確かめると Connection の列に写る */
export type Candidate = Pick<
  Connection,
  'service' | 'model' | 'destinations' | 'routes' | 'verify'
> & {
  readonly name: string
  readonly fields: readonly {
    readonly name: string
    readonly prompt: string
    readonly prefix?: string
  }[]
  /** 同じアカウントの 2 つ目の登録を断る */
  readonly uniqueAccount?: true
}

export const candidates: readonly Candidate[] = z
  .array(Candidate)
  .parse([anthropic, github, slackApp])

export const candidateNames = candidates.map((c) => c.name)

export const findCandidate = (name: string) => candidates.find((c) => c.name === name)
