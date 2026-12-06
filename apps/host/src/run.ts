import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { runAgent } from '@kurumi/agent/agent'
import { ensureImage } from '@kurumi/agent/image'
import { openSandbox, removeSandbox, type SandboxSpec } from '@kurumi/agent/sandbox'
import { ConnectionError, openConnections } from '@kurumi/connections/store'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type GatewayEvent, startCredentialGateway } from '@kurumi/credential-gateway/gateway'

export const dockerLabel = 'kurumi-v2'

const modelApi = 'api.anthropic.com:443'

export type RunOptions = {
  readonly home: string
  readonly connectionNames: readonly string[]
  readonly prompt: string
  readonly log?: (event: GatewayEvent) => void
}

export const runOnce = async (o: RunOptions) => {
  const store = openConnections(o.home)
  let credentials
  try {
    credentials = store.credentials(o.connectionNames)
  } finally {
    store.close()
  }
  if (!credentials.has(modelApi))
    throw new ConnectionError(`name a connection for ${modelApi} (e.g. -c anthropic)`)
  const [ca, image] = await Promise.all([ensureCa(join(o.home, 'ca')), ensureImage()])
  const id = randomBytes(6).toString('hex')
  const dir = join(o.home, 'runs', id)
  const dirs = {
    configDir: join(dir, 'cfg'),
    workspaceDir: join(dir, 'work'),
    homeDir: join(dir, 'home'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
  const proxyToken = randomBytes(24).toString('hex')
  const gateway = await startCredentialGateway({ ca, proxyToken, credentials, log: o.log })
  const spec: SandboxSpec = {
    name: `kurumi-v2-${id}`,
    label: dockerLabel,
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    caBundlePath: ca.bundlePath,
    gatewayPort: gateway.port,
    proxyToken,
  }
  const cleanUp = async () => {
    await removeSandbox(spec)
    gateway.stop()
  }
  // 既定の SIGINT は finally を走らせずに終わり、-d で起こした中継とネットワークが残る
  const interrupted = () => void cleanUp().finally(() => process.exit(130))
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  try {
    const result = await runAgent(await openSandbox(spec), o.prompt)
    return { workspace: dirs.workspaceDir, result }
  } finally {
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    await cleanUp()
  }
}
