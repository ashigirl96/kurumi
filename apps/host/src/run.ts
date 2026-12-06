import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { runAgent } from '@kurumi/agent/agent'
import { ensureImage } from '@kurumi/agent/image'
import { openSandbox } from '@kurumi/agent/sandbox'
import { openConnections } from '@kurumi/connections/store'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type GatewayEvent, startCredentialGateway } from '@kurumi/credential-gateway/gateway'

/** Kurumi が作るコンテナとネットワークの名札。main の Kurumi の名札と重ならない */
export const dockerLabel = 'kurumi-v2'

export type RunOptions = {
  readonly home: string
  /** この実行の Credential Gateway が秘密を付けてよい Connection */
  readonly connections: readonly string[]
  readonly prompt: string
  readonly log?: (event: GatewayEvent) => void
}

/** 1 回の実行ごとに、作業場所・Credential Gateway・中継・ネットワークを作り、終わったら作業場所のほかを消す */
export const runOnce = async (o: RunOptions) => {
  const store = openConnections(o.home)
  let credentials
  try {
    credentials = store.credentials(o.connections)
  } finally {
    store.close()
  }
  const [ca, image] = await Promise.all([ensureCa(join(o.home, 'ca')), ensureImage()])
  const id = randomBytes(6).toString('hex')
  const dir = join(o.home, 'runs', id)
  const dirs = {
    configDir: join(dir, 'cfg'),
    workspaceDir: join(dir, 'work'),
    homeDir: join(dir, 'home'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
  const token = randomBytes(24).toString('hex')
  const gateway = await startCredentialGateway({ ca, token, credentials, log: o.log })
  try {
    const sandbox = await openSandbox({
      name: `kurumi-v2-${id}`,
      label: dockerLabel,
      image,
      user: `${process.getuid!()}:${process.getgid!()}`,
      ...dirs,
      caBundlePath: ca.bundlePath,
      gatewayPort: gateway.port,
      token,
    })
    try {
      return { workspace: dirs.workspaceDir, result: await runAgent(sandbox, o.prompt) }
    } finally {
      await sandbox.dispose()
    }
  } finally {
    gateway.stop()
  }
}
