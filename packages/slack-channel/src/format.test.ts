import { describe, expect, test } from 'bun:test'

import { markdownToMrkdwn, renderOutbound, splitMessage } from './format.ts'

describe('markdownToMrkdwn', () => {
  test('太字・斜体・取り消し線・リンク・見出し・箇条書きを Slack の書式にする', () => {
    expect(markdownToMrkdwn('**太字** と *斜体* と ~~消す~~')).toBe('*太字* と _斜体_ と ~消す~')
    expect(markdownToMrkdwn('[docs](https://example.com/a?b=1)')).toBe(
      '<https://example.com/a?b=1|docs>',
    )
    expect(markdownToMrkdwn('# 見出し\n- 一つ\n* 二つ')).toBe('*見出し*\n• 一つ\n• 二つ')
  })

  test('コードの中は書式を変えない', () => {
    const input = '`**x**` と\n```ts\nconst a = **b** * 2\n# not heading\n```'
    expect(markdownToMrkdwn(input)).toBe(input)
  })

  test('Slack が記号として読む文字を退避する', () => {
    expect(markdownToMrkdwn('a < b & <@U1>')).toBe('a &lt; b &amp; &lt;@U1&gt;')
  })
})

describe('splitMessage', () => {
  test('上限以下なら分けない', () => {
    expect(splitMessage('short', 50)).toEqual(['short'])
  })

  test('行の切れ目で上限以下に分け、つなぐと元の文になる', () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
    const chunks = splitMessage(text, 100)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((c) => c.length <= 100)).toBe(true)
    expect(chunks.join('\n')).toBe(text)
  })

  test('コードブロックの途中で切るときは閉じて開き直す', () => {
    const code = Array.from({ length: 60 }, (_, i) => `x${i}`).join('\n')
    const chunks = splitMessage(`before\n\`\`\`ts\n${code}\n\`\`\`\nafter`, 80)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(80)
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0)
    }
    expect(chunks[1]!.startsWith('```ts\n')).toBe(true)
  })

  test('開き直す fence の行が余白に収まらないほど長いときは、fence だけで開き直し、どの部分も上限に収める', () => {
    const chunks = splitMessage(`\`\`\`${'x'.repeat(120)}\n${'a'.repeat(2900)}\n\`\`\``, 3000)
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3000)
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0)
    }
    expect(chunks[1]!.startsWith('```\n')).toBe(true)
  })

  test('1 行が上限より長くても分ける', () => {
    const chunks = splitMessage('a'.repeat(1000), 300)
    expect(chunks.every((c) => c.length <= 300)).toBe(true)
    expect(chunks.join('')).toBe('a'.repeat(1000))
  })
})

describe('renderOutbound', () => {
  test('progress だけが文に飾りを付ける。知らせの見出しは文に入れない', () => {
    expect(renderOutbound({ kind: 'final', body: 'done' })).toEqual(['done'])
    expect(renderOutbound({ kind: 'progress', body: 'working' })).toEqual([
      ':hourglass_flowing_sand: working',
    ])
    expect(renderOutbound({ kind: 'notice', body: 'hi' })).toEqual(['hi'])
  })
})

describe('悪意のある長い入力', () => {
  const units = [
    '[',
    '[a](https://x',
    '(https://',
    '*',
    '**',
    '_',
    '~',
    '`',
    '```',
    '#',
    '- ',
    '\n',
  ]
  test.each(units)('%j の繰り返し 40 万字を 1 秒未満で変換する', (unit) => {
    const body = unit.repeat(Math.ceil(400_000 / unit.length))
    const start = performance.now()
    renderOutbound({ kind: 'final', body })
    expect(performance.now() - start).toBeLessThan(1000)
  })
})
