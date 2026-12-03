import { describe, expect, test } from 'bun:test'

import {
  type ConnectorConfig,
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

test('the image tag comes from the files of the build context', () => {
  expect(connectorImageTag()).toMatch(/^kurumi-connector:[0-9a-f]{12}$/)
})
