// 本物の Connector Sandbox（`codemode.ts`）で、Codemode の action が渡したファイルを読み、`ctx.outputDir` に書いたファイルが返ること。
// KURUMI_REAL_CHECKS=1 のときだけ流れる。Docker と Connector のイメージだけを使い、上流には出ない。
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ConnectorRef } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { connectorImageTag, dockerConnectorSandbox } from '../sandbox/connector-sandbox.ts'
import { makeConnectors } from '../sandbox/connectors.ts'
import { realChecksEnabled, realLabel } from './support.ts'

const shout: ConnectorRef = { name: 'shout', origin: 'added', digest: 'test' }
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`

const plugin = `
import { readFileSync, writeFileSync } from 'node:fs'
export default function (rl) {
  rl.setName('shout')
  rl.registerAction('text.shout', {
    access: 'read',
    description: 'upper-case a file',
    inputSchema: { path: { type: 'string', required: true } },
    async execute(input, ctx) {
      writeFileSync(ctx.outputDir + '/loud.txt', readFileSync(input.path, 'utf8').toUpperCase())
      return { wrote: 'loud.txt' }
    },
  })
}
`

// `kurumi connector add` が固定する木と同じ形。依存は 1 つだけ
const addedTree = () => {
  const root = mkdtempSync(join(tmpdir(), 'kurumi-real-connector-'))
  const pkg = join(root, 'node_modules', 'shout')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { shout: '1.0.0' } }))
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'shout', version: '1.0.0', type: 'module', main: 'index.js' }),
  )
  writeFileSync(join(pkg, 'index.js'), plugin)
  return root
}

describe.skipIf(!realChecksEnabled)('本物の Connector Sandbox がファイルを受け渡す', () => {
  test('action は渡したファイルの path を読み、ctx.outputDir に書いたファイルが結果に付く', async () => {
    const tree = addedTree()
    const docker = dockerConnectorSandbox({ image: connectorImageTag(), label: realLabel, user })
    const connectors = makeConnectors({
      ...docker,
      start: (o) => docker.start({ ...o, mount: tree }),
    })
    const scope = Scope.makeUnsafe()
    try {
      const outcome = await connectors.call(
        { owner: 'turn:1', connectionId: 'c-files', connector: shout },
        scope,
        {
          id: 'files-1',
          action: 'shout.text.shout',
          input: { path: { $file: 'a.txt' } },
          files: [
            {
              name: 'a.txt',
              mediaType: 'text/plain',
              base64: Buffer.from('hello').toString('base64'),
            },
          ],
        },
        async () => ({ kind: 'unknown' }),
      )
      expect(outcome).toEqual({
        kind: 'done',
        ok: true,
        value: { wrote: 'loud.txt' },
        files: [
          {
            name: 'loud.txt',
            mediaType: 'application/octet-stream',
            base64: Buffer.from('HELLO').toString('base64'),
          },
        ],
      })
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      rmSync(tree, { recursive: true, force: true })
    }
  }, 60_000)
})
