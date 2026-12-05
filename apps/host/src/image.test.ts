import { afterEach, describe, expect, test } from 'bun:test'

import { agentImageTag } from '@kurumi/agent-runtime/sandbox/agent-sandbox'
import { connectorImageTag } from '@kurumi/agent-runtime/sandbox/connector-sandbox'

import { type Responder, harness } from './cli-harness.ts'

const tag = agentImageTag()
const connectorTag = connectorImageTag()
const imageId = 'sha256:0123abcd'

const docker =
  (present: boolean, buildCode = 0): Responder =>
  ({ cmd }) => {
    if (cmd[1] === 'build') return { code: buildCode }
    if (cmd[1] === 'image') return present ? { stdout: `${imageId}\n` } : { code: 1 }
    return undefined
  }

const missingUntilBuilt = (): Responder => {
  let built = false
  return ({ cmd }) => {
    if (cmd[1] === 'build') built = true
    if (cmd[1] === 'image') return built ? { stdout: `${imageId}\n` } : { code: 1 }
    return undefined
  }
}

let h: ReturnType<typeof harness>
afterEach(() => h.cleanup())

describe('image prepare', () => {
  test('あるイメージは inspect だけで、build しない', async () => {
    h = harness('worktree', docker(true))
    const r = await h.run(['image', 'prepare'])
    expect(r).toEqual({
      code: 0,
      out: `${tag}\t${imageId}\n${connectorTag}\t${imageId}`,
      err: '',
    })
    expect(h.calls.map((c) => c.cmd)).toEqual([
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', tag],
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', connectorTag],
    ])
  })

  test('無ければ build してから ID を読む', async () => {
    h = harness('worktree', missingUntilBuilt())
    const r = await h.run(['image', 'prepare'])
    expect(r.out).toBe(`${tag}\t${imageId}\n${connectorTag}\t${imageId}`)
    expect(h.calls.map((c) => c.cmd.slice(0, 3))).toEqual([
      ['docker', 'image', 'inspect'],
      ['docker', 'build', '-t'],
      ['docker', 'image', 'inspect'],
      ['docker', 'image', 'inspect'],
    ])
    const build = h.calls[1]!
    expect(build.cmd.slice(2, 4)).toEqual(['-t', tag])
    expect(build.inherit).toBe(true)
  })

  test('--rebuild は、あっても --pull --no-cache で build する', async () => {
    h = harness('worktree', docker(true))
    const r = await h.run(['image', 'prepare', '--rebuild'])
    expect(r.code).toBe(0)
    const build = h.calls.find((c) => c.cmd[1] === 'build')!
    expect(build.cmd.slice(0, 5)).toEqual(['docker', 'build', '--pull', '--no-cache', '-t'])
    expect(build.cmd[5]).toBe(tag)
  })

  test('build が失敗したら 1 で終わり、成功の行を出さない', async () => {
    h = harness('worktree', docker(false, 7))
    const r = await h.run(['image', 'prepare'])
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toContain('exit 7')
  })

  test('暫定の本番のタグには触れない', async () => {
    h = harness('worktree', missingUntilBuilt())
    await h.run(['image', 'prepare', '--rebuild'])
    expect(h.calls.flatMap((c) => c.cmd)).not.toContain('kurumi-agent:sdk-0.3.332-r2')
    expect(tag).not.toBe('kurumi-agent:sdk-0.3.332-r2')
  })
})
