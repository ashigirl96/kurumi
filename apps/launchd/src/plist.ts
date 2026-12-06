const xml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const string = (value: string) => `<string>${xml(value)}</string>`

export type Agent = {
  readonly label: string
  readonly program: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly log: string
}

/** ログインで起こし、落ちたら起こし直す LaunchAgent。止めるときは Host が Run を片付け終えるまで 60 秒待つ */
export const plistOf = (a: Agent) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${string(a.label)}
  <key>ProgramArguments</key><array>${a.program.map(string).join('')}</array>
  <key>WorkingDirectory</key>${string(a.cwd)}
  <key>EnvironmentVariables</key><dict>
${Object.entries(a.env)
  .map(([k, v]) => `    <key>${xml(k)}</key>${string(v)}`)
  .join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key>${string(a.log)}
  <key>StandardErrorPath</key>${string(a.log)}
</dict></plist>
`
