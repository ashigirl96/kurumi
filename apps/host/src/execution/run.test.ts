import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { fakeDocker } from '../testing/harness.ts'
import type { Ending } from '../testing/run-probe.ts'

const probe = async (access: 'all' | 'read', ending: Ending) => {
  const docker = fakeDocker()
  docker.script({ steps: [{ wait: 'hold' }] })
  try {
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, '..', 'testing', 'run-probe.ts')],
      {
        env: {
          ...process.env,
          ...docker.env,
          PROBE_ACCESS: access,
          PROBE_ENDING: ending,
          PROBE_DIR: docker.bin,
        },
        stdout: 'pipe',
        stderr: 'inherit',
      },
    )
    const out = await new Response(proc.stdout).text()
    await proc.exited
    return out.trim().split(' ')
  } finally {
    docker.remove()
  }
}

test('名札は Run が決めた権限で、Run の Agent Sandbox が動いている間だけ有効で、Run が終わると外れる', async () => {
  for (const access of ['all', 'read'] as const)
    expect(await probe(access, 'finish')).toEqual([access, '-', 'true'])
})

test('中断された Run の名札も外れる', async () => {
  expect((await probe('all', 'interrupt')).slice(0, 2)).toEqual(['all', '-'])
})
