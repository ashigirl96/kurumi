import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { type ImageAction, kurumiPlugin } from '@kurumi/agent/image'
import type { Connection, PluginBinding } from '@kurumi/connections/model'
import { Effect, Semaphore } from 'effect'

import { RunSetupError } from './agent-sandbox/service.ts'
import { codemodeDir, instructionsDir, writeAtomically } from './home.ts'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const actionsRulePath = (home: string) =>
  join(instructionsDir(home), '.claude', 'rules', 'kurumi-actions.md')

const codemodeConfigPath = (home: string) => join(codemodeDir(home), 'config.json')

/** Plugin は設定に秘密の欄が無いと読み込まれないので、欄を埋める偽の値を作る。本物は Credential Gateway が付ける */
const dummySecret = (plugin: PluginBinding) => `kurumi-dummy-${plugin.name}-secret`

const withPluginOf = (enabled: readonly Connection[]) =>
  enabled.flatMap(({ name, plugin }) => (plugin?.enabled ? [{ name, plugin }] : []))

/** 同梱の Plugin は有効な Connection の有効な Plugin が名指ししたときだけ読み込まれ、`kurumi` はイメージが常に持つ。Action が使えるかはここだけで決める */
const usableActions = (actions: readonly ImageAction[], enabled: readonly Connection[]) => {
  const pluginNames = new Set(withPluginOf(enabled).map((c) => c.plugin.name))
  return actions.filter((a) => a.plugin === kurumiPlugin || pluginNames.has(a.plugin))
}

const codemodeFiles = (enabled: readonly Connection[], actions: readonly ImageAction[]) => {
  const withPlugin = withPluginOf(enabled)
  const config = {
    connections: withPlugin.map(({ name, plugin }) => ({
      name,
      plugin: plugin.name,
      config: { [plugin.secretField]: dummySecret(plugin) },
    })),
  }
  const usable = usableActions(actions, enabled)
  const rules = [
    '# Actions',
    '',
    "Run JavaScript with `codemode exec '<code>'`.",
    'The code is the body of an async function: `return` the value you want to read.',
    'Each plugin is a global, e.g. `await kurumi.schedules.list()`.',
    'Look up the input of an Action with `await actions.describe("<plugin>.<action>")`.',
    '',
    'Available Actions (`<plugin>.<action>`, access, description):',
    ...usable.map((a) => `- ${a.plugin}.${a.action} [${a.access}] ${a.description}`),
    '',
  ].join('\n')
  return { config: `${JSON.stringify(config, null, 2)}\n`, rules }
}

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
  // 読み取り専用の mount の中に、イメージの Plugin を重ねる先を Docker に作らせない
  mkdirSync(join(codemodeDir(home), 'plugins'), { recursive: true })
}

export const makeCodemodeFiles = (
  home: string,
  enabledConnections: () => readonly Connection[],
  readActions: Effect.Effect<readonly ImageAction[], unknown>,
) => {
  // Action の案内と Codemode の設定は Kurumi Home に 1 組で、書き手はこの処理だけ。直列にして、並行の変更の古い読みが新しい読みを上書きしないようにする
  const syncLock = Semaphore.makeUnsafe(1)
  // `changes` は DB の変更の回数、`written` はファイルに映した回数。起動のときは必ず書く
  let changes = 1
  let written = 0
  const sync = Effect.gen(function* () {
    const seen = changes
    if (written === seen) return
    const enabled = enabledConnections()
    const actions = yield* readActions.pipe(
      Effect.mapError((e) => new RunSetupError(`the Action list is unavailable: ${messageOf(e)}`)),
    )
    yield* Effect.try({
      try: () => writeCodemodeFiles(home, enabled, actions),
      catch: (e) =>
        new RunSetupError(
          `could not write the Action rule and the Codemode config: ${messageOf(e)}`,
        ),
    })
    written = seen
  }).pipe(syncLock.withPermits(1))
  /** 失敗しても DB が正本で、次の Run の開始で作り直す */
  const changed = Effect.sync(() => changes++).pipe(
    Effect.andThen(sync),
    Effect.catch((e) =>
      Effect.logWarning('could not update the Action rule and the Codemode config', e),
    ),
  )
  const usable = Effect.map(readActions, (actions) => usableActions(actions, enabledConnections()))
  return { sync, changed, usable }
}
