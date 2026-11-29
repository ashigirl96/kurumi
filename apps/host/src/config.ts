import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { failure } from './exit-codes.ts'

const opRef = z.string().regex(/^op:\/\/.+/, 'must be an op:// reference')

const fileSchema = z.object({
  image: z.string().min(1),
  agent: z.object({ name: z.string().min(1), instructionsPath: z.string().min(1) }),
  slackUserId: z.string().min(1),
  secrets: z.object({
    modelToken: opRef,
    githubPat: opRef,
    slackAppToken: opRef,
    slackBotToken: opRef,
  }),
  git: z.object({ name: z.string().min(1), email: z.string().min(1) }),
  model: z.string().min(1).optional(),
})

export type KurumiPaths = ReturnType<typeof kurumiPaths>

export const kurumiHome = () => process.env.KURUMI_HOME ?? join(homedir(), '.kurumi')

export const kurumiPaths = (home: string) => ({
  home,
  config: join(home, 'config.json'),
  db: join(home, 'kurumi.db'),
  data: join(home, 'data'),
  ca: join(home, 'ca'),
  logs: join(home, 'logs'),
})

export type KurumiConfig = z.infer<typeof fileSchema> & {
  readonly instructions: string
  readonly paths: KurumiPaths
}

export const loadConfig = (home: string = kurumiHome()) =>
  Effect.tryPromise({
    try: async (): Promise<KurumiConfig> => {
      const paths = kurumiPaths(home)
      const parsed = fileSchema.parse(JSON.parse(await readFile(paths.config, 'utf8')))
      const instructions = await readFile(resolve(home, parsed.agent.instructionsPath), 'utf8')
      return { ...parsed, instructions, paths }
    },
    catch: (e) =>
      failure('config', e instanceof z.ZodError ? z.prettifyError(e).replaceAll('\n', '; ') : e),
  })
