import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { Effect } from 'effect'

import { failure } from './exit-codes.ts'

const execFileAsync = promisify(execFile)

const docker = (check: 'docker' | 'image', args: string[]) =>
  Effect.tryPromise({
    try: () => execFileAsync('docker', args),
    catch: (e) => failure(check, e),
  }).pipe(Effect.asVoid)

export const preflight = (image: string, connectorImage: string) =>
  Effect.gen(function* () {
    yield* docker('docker', ['version'])
    yield* docker('image', ['image', 'inspect', image])
    yield* docker('image', ['image', 'inspect', connectorImage])
  })
