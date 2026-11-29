import { expect, test } from 'bun:test'

import { realSystem } from './system.ts'

test('realSystem.run は終了コードと出力を返し、env を重ねる', async () => {
  const r = await realSystem.run({
    cmd: ['sh', '-c', 'echo "$KURUMI_T"; echo bad >&2; exit 3'],
    env: { KURUMI_T: 'ok' },
  })
  expect(r).toEqual({ code: 3, stdout: 'ok\n', stderr: 'bad\n' })
})

test('env の undefined は、その変数を子に渡さない', async () => {
  process.env.KURUMI_T = 'leaked'
  try {
    const r = await realSystem.run({
      cmd: ['sh', '-c', 'echo "${KURUMI_T-unset}"'],
      env: { KURUMI_T: undefined },
    })
    expect(r.stdout).toBe('unset\n')
  } finally {
    delete process.env.KURUMI_T
  }
})

test('inherit は出力を返さない', async () => {
  const r = await realSystem.run({ cmd: ['true'], inherit: true })
  expect(r).toEqual({ code: 0, stdout: '', stderr: '' })
})
