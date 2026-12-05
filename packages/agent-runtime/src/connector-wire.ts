import { z } from 'zod'

/** Host と Connector Sandbox の間の口。標準入出力、1 行 1 JSON。`images/connector-sandbox/wire.ts` も同じ形を書く */
export const WireFile = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  mediaType: z.string().max(200),
  base64: z.string(),
})
export type WireFile = z.infer<typeof WireFile>

const Refusal = z.strictObject({ kind: z.string().max(64), message: z.string().max(2000) })

const WireReply = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('response'),
    status: z.number().int(),
    headers: z.array(z.tuple([z.string(), z.string()])),
    body64: z.string(),
  }),
  z.strictObject({ kind: z.literal('refused'), refusal: Refusal }),
  z.strictObject({ kind: z.literal('unknown') }),
])
type WireReply = z.infer<typeof WireReply>

const ToSandbox = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('call'),
    call: z.string(),
    action: z.string(),
    input: z.unknown(),
    files: z.array(WireFile),
  }),
  z.strictObject({
    t: z.literal('run'),
    call: z.string(),
    script: z.string(),
    input: z.unknown(),
  }),
  z.strictObject({
    t: z.literal('reply'),
    call: z.string(),
    seq: z.number().int(),
    reply: WireReply,
  }),
  z.strictObject({ t: z.literal('list') }),
  z.strictObject({ t: z.literal('describe'), action: z.string() }),
])
type ToSandbox = z.infer<typeof ToSandbox>

const Action = z.strictObject({ action: z.string(), description: z.string() })

export const FromSandbox = z.union([
  z.strictObject({ t: z.literal('ready'), protocol: z.literal(1) }),
  z.strictObject({
    t: z.literal('request'),
    call: z.string(),
    seq: z.number().int().min(1),
    request: z.unknown(),
  }),
  z.strictObject({
    t: z.literal('done'),
    call: z.string(),
    ok: z.literal(true),
    value: z.unknown(),
    files: z.array(WireFile),
  }),
  z.strictObject({
    t: z.literal('done'),
    call: z.string(),
    ok: z.literal(false),
    error: z.string(),
  }),
  z.strictObject({ t: z.literal('listed'), actions: z.array(Action) }),
  z.strictObject({
    t: z.literal('described'),
    action: z.string(),
    description: z.string(),
    input: z.unknown(),
    output: z.unknown(),
  }),
])
export type FromSandbox = z.infer<typeof FromSandbox>

/** 1 行の上限 */
export const maxLineBytes = 16 * 1024 * 1024
