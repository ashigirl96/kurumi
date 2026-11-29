import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeSlack } from '@kurumi/slack-channel/testing'

import { type CliDeps, runCli } from './cli.ts'
import { type Keychain, memoryKeychain } from './credentials/keychain.ts'

export const tokens = {
  model: 'sk-ant-oat01-model',
  github: 'github_pat_secret',
  app: 'xapp-1-secret',
  bot: 'xoxb-1-secret',
}

/** n 回目の呼び出しで throw する鍵束。止まった所からの流し直しを試す。 */
export const failingOn = (keychain: Keychain, method: keyof Keychain, nth = 1): Keychain => {
  let calls = 0
  const gate = (called: keyof Keychain) => {
    if (called === method && (calls += 1) === nth) throw new Error(`injected ${method} failure`)
  }
  return {
    get: async (id) => (gate('get'), keychain.get(id)),
    set: async (id, value) => (gate('set'), keychain.set(id, value)),
    delete: async (id) => (gate('delete'), keychain.delete(id)),
  }
}

export const harness = () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-cli-'))
  const keychain = memoryKeychain()
  const slack = fakeSlack()
  const opened: string[] = []
  const run = async (
    argv: readonly string[],
    values: readonly string[] = [],
    over?: Partial<CliDeps>,
  ) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(argv, {
      home,
      keychain,
      slackApiBase: slack.apiBase,
      readValues: async () => [...values],
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      openUrl: async (url) => void opened.push(url),
      ...over,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  return {
    home,
    keychain,
    slack,
    opened,
    run,
    cleanup: () => {
      slack.stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
}
