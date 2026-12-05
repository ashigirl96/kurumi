import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { failure } from '@kurumi/home/exit-codes'
import { Effect } from 'effect'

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
