import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const baselinePath = 'scripts/test-sleep-baseline.txt'

// Product code starts some of these by path (main.ts from the LaunchAgent), so imports alone cannot find them.
const outsideTests = [
  'apps/cli/src/main.ts',
  'apps/host/src/main.ts',
  // Forwarders that the wrapper starts by path.
  'apps/host/src/cli.ts',
  'apps/host/src/complete.ts',
  'packages/agent-runtime/images/connector-sandbox/codemode.ts',
  ...new Bun.Glob('packages/*/drizzle.config.ts').scanSync(root),
]

// A typeof names the type and does not sleep. The braces catch sleep taken out of bun or Effect by name.
const sleepWord =
  /(?<!typeof\s+)(?:Bun\.sleep(?:Sync)?|Effect\.sleep|\bsetTimeout\b)|timers\/promises|\{[^{}]*\bsleep(?:Sync)?\b[^{}]*\}\s*(?:=\s*(?:Bun|Effect)\b|from\s*['"](?:bun|effect\/Effect)['"])/g
const callFollows = /^\s*\(/

const sourceGlob = '{apps,packages}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'
const sources = new Set(
  [...new Bun.Glob(sourceGlob).scanSync(root)].filter((file) => !file.includes('node_modules/')),
)
const product = new Set<string>()
const reach = (file: string) => {
  if (product.has(file)) return
  product.add(file)
  const transpiler = new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts' })
  for (const { path } of transpiler.scanImports(readFileSync(join(root, file), 'utf8'))) {
    if (!/^(\.|@kurumi\/)/.test(path)) continue
    const inRepo = relative(root, realpathSync(Bun.resolveSync(path, dirname(join(root, file)))))
    if (sources.has(inRepo)) reach(inRepo)
  }
}
outsideTests.forEach(reach)

const testFiles = [...sources].filter((file) => !product.has(file)).toSorted()

const counts: string[] = []
const hidden: string[] = []
for (const file of testFiles) {
  const text = readFileSync(join(root, file), 'utf8')
  let calls = 0
  for (const match of text.matchAll(sleepWord)) {
    if (callFollows.test(text.slice(match.index + match[0].length))) calls++
    else hidden.push(`${file}:${text.slice(0, match.index).split('\n').length}: ${match[0]}`)
  }
  if (calls > 0) counts.push(`${file}:${calls}`)
}

if (hidden.length > 0) {
  console.log(hidden.join('\n'))
  console.log(`sleeps in test code that are not direct calls. Call Bun.sleep, Effect.sleep or setTimeout by name at each sleep,
not through node:timers/promises, an imported or destructured sleep, an alias or a value, so that this check counts every sleep.`)
  process.exit(1)
}

const baseline = readFileSync(join(root, baselinePath), 'utf8').trim().split('\n')
const diff = [
  ...baseline.filter((line) => !counts.includes(line)).map((line) => `< ${line}`),
  ...counts.filter((line) => !baseline.includes(line)).map((line) => `> ${line}`),
]
if (diff.length > 0) {
  console.log(diff.join('\n'))
  console.log(`the sleeps in test code (file:count, > is now) do not match ${baselinePath}.
Test code is every file of ${sourceGlob} that the files in outsideTests (scripts/check-test-sleep.ts) do not import.
more: do not sleep before reading state. Wait for the state itself with until (apps/host/src/test-kit.ts)
  or eventually / deliveredRows (packages/agent-runtime/src/testing/harness.ts). To order a fake, hold it on a Deferred gate.
fewer: lower the count in ${baselinePath}, and delete the line when it reaches 0.
Raise a count only for a sleep that proves something does not happen, or that waits on real Docker or Claude Code
in src/real/ where no Deferred gate can reach, and say why in the PR body for the operator to approve.`)
  process.exit(1)
}
