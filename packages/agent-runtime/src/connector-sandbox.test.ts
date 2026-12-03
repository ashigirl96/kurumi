import { describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mcpProtocols } from '@kurumi/connections/model'

import {
  type ConnectorConfig,
  LineTooLong,
  boundedLines,
  connectorContainerDir,
  connectorFetchArgs,
  connectorImageTag,
  connectorRunArgs,
} from './connector-sandbox.ts'

const config: ConnectorConfig = {
  image: 'kurumi-connector:test',
  label: 'kurumi.agent=h.i',
  user: '501:20',
}
const shipped = { name: 'github', origin: 'shipped' } as const

const valueOf = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1]

describe('connectorRunArgs', () => {
  const args = connectorRunArgs(config, { name: 'c1', connector: shipped, mode: 'run' })

  test('has no network, no mount and no capability, and a read-only root', () => {
    expect(valueOf(args, '--network')).toBe('none')
    expect(args).not.toContain('-v')
    expect(args).toContain('--read-only')
    expect(valueOf(args, '--cap-drop')).toBe('ALL')
    expect(valueOf(args, '--security-opt')).toBe('no-new-privileges')
    expect(valueOf(args, '--user')).toBe('501:20')
  })

  test('gives the container HOME and nothing else, and names the proxy variables so the docker client adds none', () => {
    const named = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []))
    expect(named.filter((v) => v.includes('='))).toEqual(['HOME=/tmp'])
    for (const v of ['HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'all_proxy'])
      expect(named).toContain(v)
    expect(args.join(' ')).not.toMatch(/TOKEN|CA|SSL/)
  })

  test('starts the MCP client with the same isolation and no connector name', () => {
    const mcp = connectorRunArgs(config, {
      name: 'c3',
      connector: { name: 'mcp', origin: 'mcp' },
      mode: 'run',
    })
    expect(mcp.slice(-2)).toEqual(['bun', '/opt/connector/mcp.ts'])
    expect(valueOf(mcp, '--network')).toBe('none')
    expect(mcp).not.toContain('-v')
  })

  test('puts the run under the label of the agent sandbox and the declaration under another', () => {
    expect(valueOf(args, '--label')).toBe(config.label)
    const declare = connectorRunArgs(config, { name: 'c2', connector: shipped, mode: 'declare' })
    expect(valueOf(declare, '--label')).not.toBe(config.label)
    expect(declare.slice(-2)).toEqual(['declare', 'github'])
  })

  test('a connector that was added is mounted read-only and its directory is passed', () => {
    const added = connectorRunArgs(config, {
      name: 'c3',
      connector: { name: 'x', origin: 'added', digest: 'd' },
      mode: 'run',
      mount: '/store/d',
    })
    expect(valueOf(added, '-v')).toBe('/store/d:/connector:ro')
    expect(added.at(-1)).toBe('/connector')
  })
})

describe('connectorFetchArgs', () => {
  const args = connectorFetchArgs(config, {
    name: 'f1',
    source: 'left-pad@1.3.0',
    stage: '/stage-dir',
  })

  test('has a network and one writable place, no capability, and installs without running scripts', () => {
    expect(valueOf(args, '--network')).toBe('bridge')
    expect(args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []))).toEqual(['/stage-dir:/stage'])
    expect(args).toContain('--read-only')
    expect(valueOf(args, '--cap-drop')).toBe('ALL')
    expect(args.slice(-4)).toEqual(['add', '--exact', '--ignore-scripts', 'left-pad@1.3.0'])
    // docker の client の設定 `proxies` を入れさせない
    expect(args.filter((a) => a.startsWith('HTTP_PROXY='))).toEqual([])
  })

  test('a local source is mounted read-only', () => {
    const local = connectorFetchArgs(config, {
      name: 'f2',
      source: '/x',
      sourceDir: '/x',
      stage: '/s',
    })
    expect(local).toContain('/x:/source:ro')
    expect(local.at(-1)).toBe('/source')
  })
})

test('the image tag comes from every file of the build context but the ignored ones', () => {
  expect(connectorImageTag()).toMatch(/^kurumi-connector:[0-9a-f]{12}$/)
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-context-'))
  try {
    cpSync(connectorContainerDir, dir, {
      recursive: true,
      filter: (src) => !src.includes('node_modules'),
    })
    expect(connectorImageTag(dir)).toBe(connectorImageTag())
    mkdirSync(join(dir, 'node_modules'))
    expect(connectorImageTag(dir)).toBe(connectorImageTag())
    writeFileSync(join(dir, 'extra.ts'), '')
    expect(connectorImageTag(dir)).not.toBe(connectorImageTag())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// コンテナの中は Host の package を読めないので、版を写しで持つ
test('the MCP client in the image speaks the same protocol versions as the Host', () => {
  const client = readFileSync(join(connectorContainerDir, 'mcp.ts'), 'utf8')
  expect(client).toContain(
    `const protocolVersions = [${mcpProtocols.map((v) => `'${v}'`).join(', ')}]`,
  )
})

const linesOf = async (chunks: readonly string[], max: number) => {
  const out: string[] = []
  for await (const line of boundedLines(
    (async function* () {
      for (const c of chunks) yield Buffer.from(c)
    })(),
    max,
  ))
    out.push(line)
  return out
}

describe('boundedLines', () => {
  test('改行で分け、塊をまたぐ行と CRLF と最後の行を 1 行にする', async () =>
    expect(await linesOf(['a\nb', 'c\r\nd'], 8)).toEqual(['a', 'bc', 'd']))

  test('改行の来ない出力は、上限を超えた塊で断ち、続きを読まない', async () => {
    let read = 0
    const input = (async function* () {
      for (;;) {
        read += 1
        yield Buffer.alloc(4, 'x')
      }
    })()
    const seen: string[] = []
    const failure = await (async () => {
      try {
        for await (const line of boundedLines(input, 10)) seen.push(line)
      } catch (e) {
        return e
      }
      return undefined
    })()
    expect(failure).toBeInstanceOf(LineTooLong)
    expect(seen).toEqual([])
    expect(read).toBe(3)
  })

  test('上限ちょうどの行は通す', async () =>
    expect(await linesOf(['x'.repeat(8), '\n'], 8)).toEqual(['x'.repeat(8)]))
})

describe('the wire loop inside a Connector Sandbox', () => {
  // Host が落ちて標準入力が閉じても、途中の呼び出しを待って残り続けない（Bun は待つ間 CPU を回し続ける）
  test('exits when its input closes while a call is still running', async () => {
    const child = Bun.spawn(['bun', join(import.meta.dir, 'testing', 'fake-connector.ts')], {
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'ignore',
      env: {
        ...process.env,
        FAKE_CONNECTOR_SCRIPT: JSON.stringify({ actions: { wait: [{ kind: 'hang' }] } }),
      },
    })
    void child.stdin.write(
      `${JSON.stringify({ t: 'call', call: 'c1', action: 'wait', input: {} })}\n`,
    )
    await child.stdin.flush()
    await Bun.sleep(300)
    await child.stdin.end()
    const exited = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(3000).then(() => false),
    ])
    child.kill('SIGKILL')
    expect(exited).toBe(true)
  })
})
