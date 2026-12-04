import { assignmentCommands } from './assignment-commands.ts'
import type { CommandSpec, Option } from './command-spec.ts'
import { connectionCommands } from './connection-commands.ts'
import { connectorCommands } from './connector-commands.ts'
import { egressCommands } from './egress-commands.ts'
import { oauthCommands } from './oauth-commands.ts'
import { ruleCommands } from './rule-commands.ts'
import { scheduleCommands } from './schedule-commands.ts'

export type { CommandSpec } from './command-spec.ts'

const accessChoices = ['none', 'user', 'everyone'] as const
const styleChoices = ['timeline', 'threads'] as const

const text = { kind: 'text' } as const

const conversationOptions = [
  { name: 'agent', value: text },
  { name: 'conversation', value: text, required: true },
  { name: 'thread', value: text },
] as const satisfies readonly Option[]

export const commands = {
  ...connectionCommands,
  ...connectorCommands,
  ...oauthCommands,
  ...assignmentCommands,
  ...ruleCommands,
  ...egressCommands,
  ...scheduleCommands,
  show: { words: ['show'], args: [], options: [], access: 'read' },
  set: {
    words: ['set'],
    args: [],
    options: [
      { name: 'slack-user', value: text },
      // 予定の回のターンが同時に動ける数。動いている Host には次の見回りから効く
      { name: 'occurrence-slots', value: text },
    ],
    access: 'write',
  },
  'agent set': {
    words: ['agent', 'set'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'model', value: text },
      { name: 'git-name', value: text },
      { name: 'git-email', value: text },
      // 利用者以外が登録できる、1 人あたりの有効な予定の数と期限（日）。動いている Host には次の登録から効く
      { name: 'schedule-limit', value: text },
      { name: 'schedule-days', value: text },
      { name: 'slack-app', value: { kind: 'connection' } },
      { name: 'no-slack-app', value: 'flag' },
    ],
    access: 'write',
  },
  'agent stop': {
    words: ['agent', 'stop'],
    args: [],
    options: [{ name: 'agent', value: text }],
    access: 'write',
  },
  'conversation stop': {
    words: ['conversation', 'stop'],
    args: [],
    options: conversationOptions,
    access: 'write',
  },
  'conversation reset': {
    words: ['conversation', 'reset'],
    args: [],
    options: conversationOptions,
    access: 'write',
  },
  'memory backups': {
    words: ['memory', 'backups'],
    args: [],
    options: [{ name: 'agent', value: text }],
    access: 'read',
  },
  'memory restore': {
    words: ['memory', 'restore'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'backup', value: text, required: true },
    ],
    access: 'write',
  },
  'access set': {
    words: ['access', 'set'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'access', value: { kind: 'choice', values: accessChoices }, required: true },
    ],
    access: 'write',
  },
  'style set': {
    words: ['style', 'set'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'style', value: { kind: 'choice', values: styleChoices }, required: true },
    ],
    access: 'write',
  },
  'access list': {
    words: ['access', 'list'],
    args: [],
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
    args: [],
    options: [],
    access: 'write',
  },
  'launch-agent remove': {
    words: ['launch-agent', 'remove'],
    args: [],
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
    ],
    access: 'none',
  },
  __install: {
    words: ['__install'],
    args: [{ name: 'commit', value: text }],
    options: [
      { name: 'now', value: 'flag' },
      { name: 'rebuild-image', value: 'flag' },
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
