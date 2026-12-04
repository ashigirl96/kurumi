import type { OutboundToDeliver } from '@kurumi/agent-runtime/runtime'

const maxMessageLength = 3000

const maxShown = 64

/** Agent や Connector が決められる値なので、改行や空白の連なりを 1 つの空白にし、長さを切る */
export const plain = (value: string, max = maxShown) =>
  value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .slice(0, max)

const fence = '```'
const maxLinePiece = 100

type Rule = readonly [pattern: RegExp, replacement: string]

const escapes: readonly Rule[] = [
  [/&/g, '&amp;'],
  [/</g, '&lt;'],
  [/>/g, '&gt;'],
]

const BOLD = '\u0001'

const markdownRules: readonly Rule[] = [
  [/^#{1,6}[ \t]+(.+)$/gm, `${BOLD}$1${BOLD}`],
  [/^([ \t]*)[-*+][ \t]+/gm, '$1• '],
  [/\*\*(.+?)\*\*|__(.+?)__/g, `${BOLD}$1$2${BOLD}`],
  [/(?<![*\w])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![*\w])/g, '_$1_'],
  [/~~(.+?)~~/g, '~$1~'],
  [/\[([^[\]\n]+)\]\((https?:\/\/[^\s)[\]]+)\)/g, '<$2|$1>'],
  [new RegExp(BOLD, 'g'), '*'],
]

const applyAll = (text: string, rules: readonly Rule[]) =>
  rules.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), text)

const codePattern = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/

export const markdownToMrkdwn = (markdown: string): string =>
  markdown
    .split(codePattern)
    .map((part, index) =>
      index % 2 === 1 ? applyAll(part, escapes) : applyAll(applyAll(part, escapes), markdownRules),
    )
    .join('')

const hardSplit = (line: string, size: number): string[] =>
  line.length <= size ? [line] : [line.slice(0, size), ...hardSplit(line.slice(size), size)]

export const splitMessage = (text: string, limit = maxMessageLength): string[] => {
  const chunks: string[] = []
  let lines: string[] = []
  let length = 0
  let openFence: string | null = null
  let seeded = 0

  const closeCost = () => (openFence ? fence.length + 1 : 0)
  const flush = () => {
    chunks.push(lines.join('\n') + (openFence ? `\n${fence}` : ''))
    lines = openFence ? [openFence] : []
    seeded = lines.length
    length = openFence ? openFence.length : 0
  }

  for (const line of text
    .split('\n')
    .flatMap((l) => hardSplit(l, Math.floor(limit - Math.min(maxLinePiece, limit / 2))))) {
    const added = line.length + (lines.length > 0 ? 1 : 0)
    if (lines.length > seeded && length + added + closeCost() > limit) flush()
    length += line.length + (lines.length > 0 ? 1 : 0)
    lines.push(line)
    if (line.trimStart().startsWith(fence)) openFence = openFence ? null : line.trim()
  }
  if (lines.length > seeded || chunks.length === 0) {
    chunks.push(lines.join('\n'))
  }
  return chunks
}

const decorations: Record<OutboundToDeliver['kind'], (mrkdwn: string) => string> = {
  final: (mrkdwn) => mrkdwn,
  progress: (mrkdwn) => `:hourglass_flowing_sand: ${mrkdwn}`,
  notice: (mrkdwn) => mrkdwn,
  schedule: (mrkdwn) => mrkdwn,
}

export const renderOutbound = (message: Pick<OutboundToDeliver, 'kind' | 'body'>): string[] =>
  splitMessage(decorations[message.kind](markdownToMrkdwn(message.body)))
