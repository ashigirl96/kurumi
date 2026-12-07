import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ImageAction } from '@kurumi/agent/image'
import type { PluginBinding } from '@kurumi/connections/model'

export type PluginUse = { readonly connection: string; readonly plugin: PluginBinding }

/** Plugin は設定に秘密の欄が無いと読み込まれないので、欄を埋める偽の値を作る。本物は Credential Gateway が付ける */
const dummySecret = (plugin: PluginBinding) => `kurumi-dummy-${plugin.name}-secret`

const codemodeFiles = (uses: readonly PluginUse[], actions: readonly ImageAction[]) => {
  const config = {
    connections: uses.map(({ connection, plugin }) => ({
      name: connection,
      plugin: plugin.name,
      config: { [plugin.secretField]: dummySecret(plugin) },
    })),
  }
  const names = new Set(uses.map((u) => u.plugin.name))
  const usable = actions.filter((a) => names.has(a.plugin))
  const rules =
    usable.length === 0
      ? '# Actions\n\nNo Action is available in this Run.\n'
      : [
          '# Actions',
          '',
          "Run JavaScript with `codemode exec '<code>'`.",
          'The code is the body of an async function: `return` the value you want to read.',
          'Each plugin is a global, e.g. `await github.issue.get({ owner, repo, issueNumber })`.',
          'Look up the input of an Action with `await actions.describe("<plugin>.<action>")`.',
          '',
          'Available Actions (`<plugin>.<action>`, access, description):',
          ...usable.map((a) => `- ${a.plugin}.${a.action} [${a.access}] ${a.description}`),
          '',
        ].join('\n')
  return { config: `${JSON.stringify(config, null, 2)}\n`, rules }
}

export const writeCodemodeFiles = (
  dirs: { readonly managedDir: string; readonly codemodeDir: string },
  uses: readonly PluginUse[],
  actions: readonly ImageAction[],
) => {
  const files = codemodeFiles(uses, actions)
  mkdirSync(join(dirs.managedDir, '.claude', 'rules'), { recursive: true, mode: 0o700 })
  mkdirSync(dirs.codemodeDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dirs.codemodeDir, 'config.json'), files.config)
  writeFileSync(join(dirs.managedDir, '.claude', 'rules', 'kurumi-actions.md'), files.rules)
}
