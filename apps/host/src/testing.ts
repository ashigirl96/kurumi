import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hostTokenPath } from '@kurumi/host-api'

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

/** 一時の Kurumi Home で、本物の Host のプロセスを起こす。`stop` は起こしたプロセスだけを止める */
export const startHost = async (
  webOrigin = 'http://localhost:5173',
  env: Record<string, string> = {},
) => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-host-'))
  const port = await freePort()
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
    env: {
      ...process.env,
      ...env,
      KURUMI_HOME: home,
      KURUMI_HOST_PORT: String(port),
      KURUMI_WEB_ORIGIN: webOrigin,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const url = `http://127.0.0.1:${port}`
  let token = ''
  for (let i = 0; ; i++) {
    if (existsSync(hostTokenPath(home))) token = readFileSync(hostTokenPath(home), 'utf8')
    const up = await fetch(`${url}/api/status`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(
      (r) => r.ok,
      () => false,
    )
    if (up) break
    if (i > 100) throw new Error('the Host did not start')
    await Bun.sleep(100)
  }
  return {
    home,
    url,
    token,
    stop: async () => {
      proc.kill('SIGINT')
      await proc.exited
      rmSync(home, { recursive: true, force: true })
    },
  }
}
