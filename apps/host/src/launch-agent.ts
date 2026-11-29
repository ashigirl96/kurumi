import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Places } from './home.ts'
import { instanceDir } from './paths.ts'
import type { System } from './system.ts'

export const labelOf = (instance: string) => `dev.kurumi.host.${instance}`

export const plistPathOf = (places: Places, instance: string) =>
  join(places.launchAgents, `${labelOf(instance)}.plist`)

export const hostLogPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'logs', 'host.log')

const domain = () => `gui/${process.getuid!()}`

const escapeXml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const string = (value: string) => `<string>${escapeXml(value)}</string>`

export type PlistInput = {
  readonly places: Places
  readonly home: string
  readonly instance: string
  readonly slackApiBase: string | undefined
}

export const plistOf = ({ places, home, instance, slackApiBase }: PlistInput) => {
  const log = string(hostLogPath(home, instance))
  const environment = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    KURUMI_USER_HOME: places.userHome,
    ...(slackApiBase === undefined ? {} : { KURUMI_SLACK_API_BASE: slackApiBase }),
  }
  const program = [
    join(places.current, 'bun'),
    '--no-env-file',
    join(places.current, 'apps/host/src/main.ts'),
    '--instance',
    instance,
  ]
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${string(labelOf(instance))}
  <key>ProgramArguments</key><array>${program.map(string).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>${log}
  <key>StandardErrorPath</key>${log}
  <key>EnvironmentVariables</key><dict>
${Object.entries(environment)
  .map(([k, v]) => `    <key>${escapeXml(k)}</key>${string(v)}`)
  .join('\n')}
  </dict>
</dict></plist>
`
}

/** 検証に通ったときだけ置き換えるので、失敗しても今の plist は残る。 */
export const writePlist = async (system: System, input: PlistInput) => {
  const path = plistPathOf(input.places, input.instance)
  const temp = `${path}.tmp`
  mkdirSync(input.places.launchAgents, { recursive: true })
  mkdirSync(dirname(hostLogPath(input.home, input.instance)), { recursive: true })
  writeFileSync(temp, plistOf(input))
  const lint = await system.run({ cmd: ['plutil', '-lint', temp] })
  if (lint.code !== 0) {
    rmSync(temp, { force: true })
    throw new Error(`plutil rejected the plist: ${(lint.stdout + lint.stderr).trim()}`)
  }
  renameSync(temp, path)
  return path
}

export const bootstrapAgent = async (system: System, places: Places, instance: string) => {
  const r = await system.run({
    cmd: ['launchctl', 'bootstrap', domain(), plistPathOf(places, instance)],
  })
  if (r.code !== 0)
    throw new Error(`launchctl bootstrap ${labelOf(instance)} failed: ${r.stderr.trim()}`)
}

export const bootoutAgent = (system: System, instance: string) =>
  system.run({ cmd: ['launchctl', 'bootout', `${domain()}/${labelOf(instance)}`] })

export const isLoaded = async (system: System, instance: string) =>
  (await system.run({ cmd: ['launchctl', 'print', `${domain()}/${labelOf(instance)}`] })).code === 0

export const installLaunchAgent = async (system: System, input: PlistInput) => {
  await writePlist(system, input)
  await bootoutAgent(system, input.instance)
  await bootstrapAgent(system, input.places, input.instance)
}

export const removeLaunchAgent = async (system: System, places: Places, instance: string) => {
  await bootoutAgent(system, instance)
  rmSync(plistPathOf(places, instance), { force: true })
}
