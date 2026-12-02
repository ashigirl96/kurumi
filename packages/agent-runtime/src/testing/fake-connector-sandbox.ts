import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import type { ConnectorRef } from '@kurumi/connections/model'

import type { ConnectorProcess, ConnectorSandbox } from '../connector-sandbox.ts'
import type { Script } from './fake-connector.ts'

const fakeConnectorPath = join(import.meta.dir, 'fake-connector.ts')

export type FakeConnectorSandbox = ConnectorSandbox & {
  readonly started: ConnectorRef[]
  /** 生きている子の数 */
  alive(): number
}

/** Docker を使わず、`fake-connector.ts` を子のプロセスで起こす。宣言は渡した表のまま返す */
export const fakeConnectorSandbox = (
  scriptFor: (connector: ConnectorRef) => Script,
  declarations: Readonly<Record<string, unknown>> = {},
): FakeConnectorSandbox => {
  const started: ConnectorRef[] = []
  let alive = 0
  return {
    started,
    alive: () => alive,
    declare: async (connector) => declarations[connector.name],
    start: ({ connector }): ConnectorProcess => {
      started.push(connector)
      alive += 1
      const child = spawn('bun', [fakeConnectorPath], {
        env: { ...process.env, FAKE_CONNECTOR_SCRIPT: JSON.stringify(scriptFor(connector)) },
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      child.stdin.on('error', () => {})
      const exited = new Promise<void>((resolve) =>
        child.once('close', () => {
          alive -= 1
          resolve()
        }),
      )
      return {
        send: (line) => void child.stdin.write(`${line}\n`),
        lines: createInterface({ input: child.stdout, crlfDelay: Infinity }),
        exited,
        kill: async () => {
          child.kill('SIGKILL')
          await exited
        },
      }
    },
  }
}
