import { spawn } from 'node:child_process'
import { join } from 'node:path'

import type { ConnectorRef } from '@kurumi/connections/model'

import { type ConnectorProcess, type ConnectorSandbox, boundedLines } from '../connector-sandbox.ts'
import { maxLineBytes } from '../connector-wire.ts'
import type { Script } from './fake-connector.ts'

const fakeConnectorPath = join(import.meta.dir, 'fake-connector.ts')
const mcpClientPath = join(import.meta.dir, '..', '..', 'connector-container', 'mcp.ts')

export type FakeConnectorSandbox = ConnectorSandbox & {
  readonly started: ConnectorRef[]
  /** 生きている子の数 */
  alive(): number
}

/** Docker を使わず、`fake-connector.ts` を子のプロセスで起こす。MCP は、本物のクライアント（`mcp.ts`）を起こす。宣言は渡した表のまま返す */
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
    // Docker と registry の代わりに、手元の bun が手元の path から取る
    fetch: async ({ source, stage, sourceDir }) => {
      const add = Bun.spawn(['bun', 'add', '--exact', '--ignore-scripts', sourceDir ?? source], {
        cwd: stage,
        stdout: 'ignore',
        stderr: 'pipe',
      })
      if ((await add.exited) !== 0) throw new Error(await new Response(add.stderr).text())
    },
    start: ({ connector }): ConnectorProcess => {
      started.push(connector)
      alive += 1
      const child = spawn('bun', [connector.origin === 'mcp' ? mcpClientPath : fakeConnectorPath], {
        env:
          connector.origin === 'mcp'
            ? { PATH: process.env['PATH'] ?? '' }
            : { ...process.env, FAKE_CONNECTOR_SCRIPT: JSON.stringify(scriptFor(connector)) },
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
        lines: boundedLines(child.stdout, maxLineBytes),
        exited,
        kill: async () => {
          child.kill('SIGKILL')
          await exited
        },
      }
    },
  }
}
