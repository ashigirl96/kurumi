import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentImageDir } from '@kurumi/agent/image'
import { OpenApi } from 'effect/http-api'

import { InternalApi } from './internal-api.ts'

export type PluginOperation = {
  readonly action: string
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly access: 'read' | 'write'
  readonly description: string
  readonly body: boolean
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties: Record<string, unknown>
    readonly required: string[]
    readonly additionalProperties: false
  }
}

export const operationsPath = join(agentImageDir, 'codemode-plugins', 'kurumi', 'operations.json')

export const regenerateCommand = 'bun apps/host/src/kurumi-plugin.ts'

const methods = { get: 'GET', post: 'POST', patch: 'PATCH', delete: 'DELETE' } as const
const lowerMethods = ['get', 'post', 'patch', 'delete'] as const

const isNull = (schema: unknown) =>
  typeof schema === 'object' && schema !== null && 'type' in schema && schema.type === 'null'

/** `Schema.optional` は JSON Schema に `null` を足すが、Host は `null` を受けないので、Agent には見せない */
const withoutNull = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(withoutNull)
  if (typeof schema !== 'object' || schema === null) return schema
  const entries = Object.entries(schema).map(([key, value]) => [key, withoutNull(value)] as const)
  const anyOf = entries.find(([key]) => key === 'anyOf')?.[1]
  if (Array.isArray(anyOf) && anyOf.some(isNull)) {
    const rest = anyOf.filter((member) => !isNull(member))
    const others = entries.filter(([key]) => key !== 'anyOf')
    return rest.length === 1
      ? { ...rest[0], ...Object.fromEntries(others) }
      : { ...Object.fromEntries(others), anyOf: rest }
  }
  return Object.fromEntries(entries)
}

export const kurumiPluginOperations = (): PluginOperation[] =>
  Object.entries(OpenApi.fromApi(InternalApi).paths).flatMap(([path, item]) =>
    lowerMethods.flatMap((lower) => {
      const method = methods[lower]
      const op = item[lower]
      if (op === undefined) return []
      const pathParams = (op.parameters ?? []).filter((p) => p.in === 'path')
      const body = op.requestBody?.content['application/json']?.schema as
        | { properties?: Record<string, unknown>; required?: string[] }
        | undefined
      return [
        {
          action: op.operationId,
          method,
          path,
          access: method === 'GET' ? 'read' : 'write',
          description: op.description ?? op.summary ?? op.operationId,
          body: body !== undefined,
          inputSchema: {
            type: 'object',
            properties: {
              ...Object.fromEntries(pathParams.map((p) => [p.name, { type: 'string' }])),
              ...Object.fromEntries(
                Object.entries(body?.properties ?? {}).map(([k, v]) => [k, withoutNull(v)]),
              ),
            },
            required: [...pathParams.map((p) => p.name), ...(body?.required ?? [])],
            additionalProperties: false,
          },
        } satisfies PluginOperation,
      ]
    }),
  )

if (import.meta.main)
  writeFileSync(operationsPath, `${JSON.stringify(kurumiPluginOperations(), null, 2)}\n`)
