// PROTOTYPE P4 add-on: can Chromium's own sandbox start under Kurumi's flags? bun p4-sandbox.ts >> out/p4.txt
import { EXT, cleanup, inAgent, network, section } from './lab.ts'

await cleanup()
await network(EXT, false)
section('chromium sandbox under Kurumi flags (no proxy; about:blank)')
for (const [name, flags] of [['with sandbox', ''], ['--no-sandbox', '--no-sandbox']] as const) {
  const r = await inAgent({ network: EXT, image: 'kurumi-proto:browser', extra: ['-e', 'HOME=/tmp'] },
    ['sh', '-c', `timeout 30 chromium --headless ${flags} --dump-dom about:blank 2>&1 | grep -v -i -E 'dbus|gcm|fontconfig' | tail -3; echo rc=$?`])
  console.log(`${name}: ${r.stdout.replaceAll('\n', ' | ')}`)
}
await cleanup()
process.exit(0)
