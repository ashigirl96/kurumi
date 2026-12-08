import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { kurumiPluginOperations, operationsPath, regenerateCommand } from './kurumi-plugin.ts'

test('Agent Sandbox の kurumi Plugin は、内部 API の全 operation を覆う', () => {
  expect(
    JSON.parse(readFileSync(operationsPath, 'utf8')),
    `operations.json が内部 API の定義と違う。\`${regenerateCommand}\` で作り直し、oxfmt を流す`,
  ).toEqual(JSON.parse(JSON.stringify(kurumiPluginOperations())))
})
