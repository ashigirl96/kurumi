import { type CommandSpec, commands } from './commands.ts'
import type { CredentialKind } from './credentials/ledger.ts'

export type Sources = {
  readonly instances: readonly string[]
  readonly connections: readonly string[]
  readonly credentials: readonly { readonly name: string; readonly kind: CredentialKind }[]
}

type Value = Exclude<CommandSpec['options'][number]['value'], 'flag'>

const visible = (Object.values(commands) as readonly CommandSpec[]).filter((c) => !c.hidden)

const valuesOf = (value: Value, sources: Sources): readonly string[] => {
  switch (value.kind) {
    case 'instance':
      return sources.instances
    case 'connection':
      return sources.connections
    case 'credential':
      return sources.credentials.filter((c) => !value.of || c.kind === value.of).map((c) => c.name)
    case 'choice':
      return value.values
    default:
      return []
  }
}

const optionOf = (spec: CommandSpec, token: string) =>
  token.startsWith('--') ? spec.options.find((o) => o.name === token.slice(2)) : undefined

export const complete = (words: readonly string[], sources: Sources): string[] => {
  const partial = words.at(-1) ?? ''
  const before = words.slice(0, -1)
  const spec = visible.find((c) => c.words.every((w, i) => before[i] === w))
  const found = spec
    ? candidatesAfter(spec, before.slice(spec.words.length), partial, sources)
    : visible
        .filter((c) => before.every((w, i) => c.words[i] === w))
        .flatMap((c) => c.words.slice(before.length, before.length + 1))
  return [...new Set(found)].filter((c) => c.startsWith(partial))
}

const candidatesAfter = (
  spec: CommandSpec,
  rest: readonly string[],
  partial: string,
  sources: Sources,
): readonly string[] => {
  const used = new Set<string>()
  let positionals = 0
  let pending: Value | undefined
  for (const token of rest) {
    if (pending) {
      pending = undefined
      continue
    }
    const option = optionOf(spec, token)
    if (option) {
      used.add(option.name)
      if (option.value !== 'flag') pending = option.value
    } else if (!token.startsWith('--')) positionals += 1
  }
  if (pending) return valuesOf(pending, sources)
  const flags = spec.options.filter((o) => !used.has(o.name)).map((o) => `--${o.name}`)
  const arg = spec.args[positionals]
  if (partial.startsWith('-') || !arg) return flags
  return valuesOf(arg.value, sources)
}

export const zshScript = `#compdef kurumi
_kurumi() {
  local out
  out=$(kurumi __complete "\${(@)words[2,CURRENT]}" 2>/dev/null)
  local -a candidates
  candidates=(\${(f)out})
  (( \${#candidates} )) && compadd -- \${candidates}
}
if [[ $funcstack[1] == _kurumi ]]; then _kurumi "$@"; else compdef _kurumi kurumi; fi
`
