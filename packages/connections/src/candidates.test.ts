import { describe, expect, test } from 'bun:test'

import { candidates } from './candidates.ts'
import { type VerifyFetch, VerifyFailed, verifyCredential } from './verify.ts'

const key = (d: { host: string; port: number }) => `${d.host}:${d.port}`

describe('同梱の候補', () => {
  test.each(candidates.map((c) => [c.name, c] as const))('%s の形が整っている', (_, c) => {
    const destinations = new Set(c.destinations.map(key))
    expect(c.destinations.length).toBeGreaterThan(0)
    for (const d of c.routes.cli?.destinations ?? []) expect(destinations.has(key(d))).toBe(true)
    for (const step of c.verify ?? []) expect(destinations.has(key(step))).toBe(true)
    const fields = new Set(c.fields.map((f) => f.name))
    for (const { attach } of c.destinations) {
      if (attach?.kind === 'basic') expect(fields.has(attach.field)).toBe(true)
      if (attach?.kind === 'header')
        for (const m of attach.format.matchAll(/\{(\w+)\}/g)) expect(fields.has(m[1]!)).toBe(true)
    }
    expect(c.destinations.every((d) => d.host === d.host.toLowerCase() && d.port === 443)).toBe(
      true,
    )
  })

  test('モデルの API の候補だけが model で、GitHub は github.com と api.github.com に付け方が違う', () => {
    expect(candidates.filter((c) => c.model).map((c) => c.name)).toEqual(['anthropic'])
    const github = candidates.find((c) => c.name === 'github')!
    expect(github.destinations.map((d) => [d.host, d.attach?.kind])).toEqual([
      ['github.com', 'basic'],
      ['api.github.com', 'header'],
    ])
  })
})

const answer =
  (status: number, json: unknown): VerifyFetch =>
  async () =>
    Response.json(json, { status })

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  )

describe('verifyCredential', () => {
  const destinations = [
    { host: 'a.test', port: 443, attach: { kind: 'header', header: 'x-key', format: '{value}' } },
  ] as const
  test('宛先の付け方で問い合わせ、答えた欄を繋げてアカウントにする', async () => {
    const seen: Headers[] = []
    const account = await verifyCredential(
      [
        { host: 'a.test', port: 443, method: 'GET', path: '/me', account: ['team', 'bot'] },
        { host: 'a.test', port: 443, method: 'POST', path: '/ok', okField: 'ok' },
      ],
      destinations,
      { value: 'v1' },
      async (url, init) => {
        seen.push(init.headers)
        return Response.json({ team: 'T1', bot: 'B1', ok: true, url })
      },
    )
    expect(account).toBe('T1-B1')
    expect(seen.map((h) => h.get('x-key'))).toEqual(['v1', 'v1'])
  })

  test('断られた、okField が true でない、アカウントの欄が無い、届かないは、どれも失敗にする', async () => {
    const step = { host: 'a.test', port: 443, method: 'GET', path: '/me' } as const
    expect(
      await failureOf(verifyCredential([step], destinations, { value: 'v' }, answer(401, {}))),
    ).toBeInstanceOf(VerifyFailed)
    expect(
      await failureOf(
        verifyCredential(
          [{ ...step, okField: 'ok' }],
          destinations,
          { value: 'v' },
          answer(200, { ok: false }),
        ),
      ),
    ).toBeInstanceOf(VerifyFailed)
    expect(
      await failureOf(
        verifyCredential(
          [{ ...step, account: ['login'] }],
          destinations,
          { value: 'v' },
          answer(200, {}),
        ),
      ),
    ).toBeInstanceOf(VerifyFailed)
    expect(
      await failureOf(
        verifyCredential([step], destinations, { value: 'v' }, async () => {
          throw new Error('offline')
        }),
      ),
    ).toBeInstanceOf(VerifyFailed)
  })
})
