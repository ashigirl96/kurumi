import type { CredentialKind } from './credentials/ledger.ts'

export type Value =
  | { readonly kind: 'instance' }
  | { readonly kind: 'credential'; readonly of?: CredentialKind }
  | { readonly kind: 'connection' }
  | { readonly kind: 'new' }
  | { readonly kind: 'choice'; readonly values: readonly string[] }
  | { readonly kind: 'text' }
export type Arg = { readonly name: string; readonly value: Value }
export type Option = {
  readonly name: string
  readonly value: Value | 'flag'
  readonly required?: true
}

export type CommandSpec = {
  readonly words: readonly [string, ...string[]]
  readonly args: readonly Arg[]
  readonly options: readonly Option[]
  readonly access: 'write' | 'read' | 'none'
  readonly hidden?: true
}
