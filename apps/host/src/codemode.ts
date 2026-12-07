import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { ImageAction } from '@kurumi/agent/image'
import type { Connection, PluginBinding } from '@kurumi/connections/model'

import { codemodeDir, instructionsDir, writeAtomically } from './sessions.ts'

const actionsRulePath = (home: string) =>
  join(instructionsDir(home), '.claude', 'rules', 'kurumi-actions.md')

const codemodeConfigPath = (home: string) => join(codemodeDir(home), 'config.json')

/** Plugin は設定に秘密の欄が無いと読み込まれないので、欄を埋める偽の値を作る。本物は Credential Gateway が付ける */
const dummySecret = (plugin: PluginBinding) => `kurumi-dummy-${plugin.name}-secret`

const codemodeFiles = (enabled: readonly Connection[], actions: readonly ImageAction[]) => {
  const withPlugin = enabled.flatMap(({ name, plugin }) => (plugin ? [{ name, plugin }] : []))
  const config = {
    connections: withPlugin.map(({ name, plugin }) => ({
      name,
      plugin: plugin.name,
      config: { [plugin.secretField]: dummySecret(plugin) },
    })),
  }
  const names = new Set(withPlugin.map((c) => c.plugin.name))
  const usable = actions.filter((a) => names.has(a.plugin))
  const rules =
    usable.length === 0
      ? '# Actions\n\nNo Action is available.\n'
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

/** 書きかけを Run が読まないよう、1 つずつ名前を変えて置く */
export const writeCodemodeFiles = (
  home: string,
  enabled: readonly Connection[],
  actions: readonly ImageAction[],
) => {
  const files = codemodeFiles(enabled, actions)
  for (const [path, data] of [
    [codemodeConfigPath(home), files.config],
    [actionsRulePath(home), files.rules],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true })
    writeAtomically(home, path, data)
  }
}
