import { expect, test } from 'bun:test'

import { realSystem } from './system.ts'

test('realSystem.run は終了コードと出力を返し、env を重ねる', async () => {
  const r = await realSystem.run({
    cmd: ['sh', '-c', 'echo "$KURUMI_T"; echo bad >&2; exit 3'],
    env: { KURUMI_T: 'ok' },
  })
  expect(r).toEqual({ code: 3, stdout: 'ok\n', stderr: 'bad\n' })
})

test('inherit は出力を返さない', async () => {
  const r = await realSystem.run({ cmd: ['true'], inherit: true })
  expect(r).toEqual({ code: 0, stdout: '', stderr: '' })
})
