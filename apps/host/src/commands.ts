import type { CredentialKind } from './credentials/ledger.ts'

type Value =
  | { readonly kind: 'instance' }
  | { readonly kind: 'credential'; readonly of?: CredentialKind }
  | { readonly kind: 'new' }
  | { readonly kind: 'choice'; readonly values: readonly string[] }
  | { readonly kind: 'text' }
type Arg = { readonly name: string; readonly value: Value }
type Option = { readonly name: string; readonly value: Value | 'flag'; readonly required?: true }

export type CommandSpec = {
  readonly words: readonly [string, ...string[]]
  readonly args: readonly Arg[]
  readonly options: readonly Option[]
  readonly access: 'write' | 'read' | 'none'
  readonly hidden?: true
}

export const credentialKinds = ['model', 'github', 'slack'] as const
export const accessChoices = ['none', 'user', 'everyone'] as const
export const styleChoices = ['timeline', 'threads'] as const

const instance = { kind: 'instance' } as const
const text = { kind: 'text' } as const
const credentialOf = (of: CredentialKind) => ({ kind: 'credential', of }) as const

const conversationOptions = [
  { name: 'agent', value: text },
  { name: 'conversation', value: text, required: true },
  { name: 'thread', value: text },
] as const satisfies readonly Option[]

export const commands = {
  'credential add': {
    words: ['credential', 'add'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      {
        name: 'kind',
        value: { kind: 'choice', values: credentialKinds },
        required: true,
      },
      { name: 'expires', value: text },
    ],
    access: 'write',
  },
  'credential list': { words: ['credential', 'list'], args: [], options: [], access: 'read' },
  'credential replace': {
    words: ['credential', 'replace'],
    args: [{ name: 'name', value: { kind: 'credential' } }],
    options: [],
    access: 'write',
  },
  'credential remove': {
    words: ['credential', 'remove'],
    args: [{ name: 'name', value: { kind: 'credential' } }],
    options: [],
    access: 'write',
  },
  'instance create': {
    words: ['instance', 'create'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [{ name: 'from', value: instance }],
    access: 'write',
  },
  'instance list': { words: ['instance', 'list'], args: [], options: [], access: 'read' },
  'instance show': {
    words: ['instance', 'show'],
    args: [{ name: 'name', value: instance }],
    options: [],
    access: 'read',
  },
  'instance remove': {
    words: ['instance', 'remove'],
    args: [{ name: 'name', value: instance }],
    options: [],
    access: 'write',
  },
  'instance set': {
    words: ['instance', 'set'],
    args: [{ name: 'name', value: instance }],
    options: [{ name: 'slack-user', value: text, required: true }],
    access: 'write',
  },
  'agent set': {
    words: ['agent', 'set'],
    args: [{ name: 'instance', value: instance }],
    options: [
      { name: 'agent', value: text },
      { name: 'model', value: text },
      { name: 'git-name', value: text },
      { name: 'git-email', value: text },
      { name: 'model-credential', value: credentialOf('model') },
      { name: 'github-credential', value: credentialOf('github') },
      { name: 'slack-credential', value: credentialOf('slack') },
    ],
    access: 'write',
  },
  'agent stop': {
    words: ['agent', 'stop'],
    args: [{ name: 'instance', value: instance }],
    options: [{ name: 'agent', value: text }],
    access: 'write',
  },
  'conversation stop': {
    words: ['conversation', 'stop'],
    args: [{ name: 'instance', value: instance }],
    options: conversationOptions,
    access: 'write',
  },
  'conversation reset': {
    words: ['conversation', 'reset'],
    args: [{ name: 'instance', value: instance }],
    options: conversationOptions,
    access: 'write',
  },
  'memory backups': {
    words: ['memory', 'backups'],
    args: [{ name: 'instance', value: instance }],
    options: [{ name: 'agent', value: text }],
    access: 'read',
  },
  'memory restore': {
    words: ['memory', 'restore'],
    args: [{ name: 'instance', value: instance }],
    options: [
      { name: 'agent', value: text },
      { name: 'backup', value: text, required: true },
    ],
    access: 'write',
  },
  'access set': {
    words: ['access', 'set'],
    args: [{ name: 'instance', value: instance }],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'access', value: { kind: 'choice', values: accessChoices }, required: true },
    ],
    access: 'write',
  },
  'style set': {
    words: ['style', 'set'],
    args: [{ name: 'instance', value: instance }],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'style', value: { kind: 'choice', values: styleChoices }, required: true },
    ],
    access: 'write',
  },
  'access list': {
    words: ['access', 'list'],
    args: [{ name: 'instance', value: instance }],
    options: [],
    access: 'read',
  },
  migrate: { words: ['migrate'], args: [], options: [], access: 'write' },
  'slack create-app': {
    words: ['slack', 'create-app'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'name', value: text },
    ],
    access: 'none',
  },
  'launch-agent install': {
    words: ['launch-agent', 'install'],
    args: [{ name: 'instance', value: instance }],
    options: [],
    access: 'write',
  },
  'launch-agent remove': {
    words: ['launch-agent', 'remove'],
    args: [{ name: 'instance', value: instance }],
    options: [],
    access: 'write',
  },
  update: {
    words: ['update'],
    args: [],
    options: [
      { name: 'commit', value: text },
      { name: 'now', value: 'flag' },
      { name: 'rebuild-image', value: 'flag' },
      { name: 'adopt', value: 'flag' },
    ],
    access: 'none',
  },
  __install: {
    words: ['__install'],
    args: [{ name: 'commit', value: text }],
    options: [
      { name: 'now', value: 'flag' },
      { name: 'rebuild-image', value: 'flag' },
      { name: 'adopt', value: 'flag' },
    ],
    access: 'none',
    hidden: true,
  },
  'image prepare': {
    words: ['image', 'prepare'],
    args: [],
    options: [{ name: 'rebuild', value: 'flag' }],
    access: 'none',
  },
  'completion zsh': { words: ['completion', 'zsh'], args: [], options: [], access: 'none' },
  __complete: { words: ['__complete'], args: [], options: [], access: 'none', hidden: true },
} as const satisfies Record<string, CommandSpec>

export type CommandId = keyof typeof commands
