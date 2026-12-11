import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { type ImageAction, kurumiPlugin } from '@kurumi/agent/image'
import type { Grant, PluginBinding } from '@kurumi/connections/model'

/** Plugin は設定に秘密の欄が無いと読み込まれないので、欄を埋める偽の値を作る。本物は Credential Gateway が付ける */
const dummySecret = (plugin: PluginBinding) => `kurumi-dummy-${plugin.name}-secret`

const withPluginOf = (grants: readonly Grant[]) =>
  grants.flatMap(({ connection, plugin }) => (plugin?.enabled ? [{ connection, plugin }] : []))

/** 同梱の Plugin は Plugin を有効にした Grant が名指ししたときだけ読み込まれ、`kurumi` はイメージが常に持つ。Action が使えるかはここだけで決める */
export const usableActions = (actions: readonly ImageAction[], grants: readonly Grant[]) => {
  const pluginNames = new Set(withPluginOf(grants).map((g) => g.plugin.name))
  return actions.filter((a) => a.plugin === kurumiPlugin || pluginNames.has(a.plugin))
}

export const codemodeConfigOf = (grants: readonly Grant[]) =>
  `${JSON.stringify(
    {
      connections: withPluginOf(grants).map(({ connection, plugin }) => ({
        name: connection,
        plugin: plugin.name,
        config: { [plugin.secretField]: dummySecret(plugin) },
      })),
    },
    null,
    2,
  )}\n`

export const actionGuideOf = (grants: readonly Grant[], actions: readonly ImageAction[]) =>
  [
    '# Actions',
    '',
    "Run JavaScript with `codemode exec '<code>'`.",
    'The code is the body of an async function: `return` the value you want to read.',
    'Each plugin is a global, e.g. `await kurumi.schedules.list()`.',
    'Look up the input of an Action with `await actions.describe("<plugin>.<action>")`.',
    '',
    'Available Actions (`<plugin>.<action>`, access, description):',
    ...usableActions(actions, grants).map(
      (a) => `- ${a.plugin}.${a.action} [${a.access}] ${a.description}`,
    ),
    '',
  ].join('\n')

/** Run と Shell の tmp のディレクトリに、Codemode の設定を置く。Run の後にディレクトリごと消える */
export const writeCodemodeDir = (dir: string, config: string) => {
  // 読み取り専用の mount の中に、イメージの Plugin を重ねる先を Docker に作らせない
  mkdirSync(join(dir, 'plugins'), { recursive: true })
  writeFileSync(join(dir, 'config.json'), config, { mode: 0o600 })
}
