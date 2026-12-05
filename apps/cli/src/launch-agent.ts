import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Places } from '@kurumi/home/home'
import { hostLogPath } from '@kurumi/home/paths'
import type { System } from '@kurumi/home/system'

// launchd の label は利用者に 1 つの名前空間なので、隔てた確認の Kurumi Home が本番の Host を止めないよう識別子で分ける。
export const hostLabel = (homeId: string) => `dev.kurumi.host.${homeId}`

export const plistPathOf = (places: Places, label: string) =>
  join(places.launchAgents, `${label}.plist`)

const domain = () => `gui/${process.getuid!()}`

const escapeXml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const string = (value: string) => `<string>${escapeXml(value)}</string>`

export type PlistInput = {
  readonly places: Places
  readonly home: string
  readonly label: string
  readonly slackApiBase: string | undefined
}

export const plistOf = ({ places, home, label, slackApiBase }: PlistInput) => {
  const log = string(hostLogPath(home))
  const environment = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    KURUMI_USER_HOME: places.userHome,
    ...(slackApiBase === undefined ? {} : { KURUMI_SLACK_API_BASE: slackApiBase }),
  }
  const program = [
    join(places.current, 'bun'),
    '--no-env-file',
    join(places.current, 'apps/host/src/main.ts'),
  ]
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${string(label)}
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

export const writePlist = async (system: System, input: PlistInput) => {
  const path = plistPathOf(input.places, input.label)
  const temp = `${path}.tmp`
  mkdirSync(input.places.launchAgents, { recursive: true })
  mkdirSync(dirname(hostLogPath(input.home)), { recursive: true })
  writeFileSync(temp, plistOf(input))
  const lint = await system.run({ cmd: ['plutil', '-lint', temp] })
  if (lint.code !== 0) {
    rmSync(temp, { force: true })
    throw new Error(`plutil rejected the plist: ${(lint.stdout + lint.stderr).trim()}`)
  }
  renameSync(temp, path)
  return path
}

export const bootstrapAgent = async (system: System, places: Places, label: string) => {
  const r = await system.run({
    cmd: ['launchctl', 'bootstrap', domain(), plistPathOf(places, label)],
  })
  if (r.code !== 0) throw new Error(`launchctl bootstrap ${label} failed: ${r.stderr.trim()}`)
}

export const bootoutAgent = (system: System, label: string) =>
  system.run({ cmd: ['launchctl', 'bootout', `${domain()}/${label}`] })

export const isLoaded = async (system: System, label: string) =>
  (await system.run({ cmd: ['launchctl', 'print', `${domain()}/${label}`] })).code === 0

export const installLaunchAgent = async (system: System, input: PlistInput) => {
  await writePlist(system, input)
  await bootoutAgent(system, input.label)
  await bootstrapAgent(system, input.places, input.label)
}

export const removeLaunchAgent = async (system: System, places: Places, label: string) => {
  await bootoutAgent(system, label)
  rmSync(plistPathOf(places, label), { force: true })
}
