import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { ensureCa } from '@kurumi/credential-gateway/ca'
import { Effect } from 'effect'

import type { KurumiConfig } from './config.ts'
import { failure } from './exit-codes.ts'

const execFileAsync = promisify(execFile)

const docker = (check: 'docker' | 'image', args: string[]) =>
  Effect.tryPromise({
    try: () => execFileAsync('docker', args),
    catch: (e) => failure(check, e),
  }).pipe(Effect.asVoid)

export const checkDocker = docker('docker', ['version'])

export const checkImage = (image: string) => docker('image', ['image', 'inspect', image])

export const checkCa = (dir: string) =>
  ensureCa(dir).pipe(
    Effect.asVoid,
    Effect.mapError((e) => failure('ca', e.cause)),
  )

// 鍵束と 1Password は secrets.ts の読み取りそのものが確認になり、中継は組み立ての側で確かめる。
export const preflight = (config: KurumiConfig) =>
  Effect.gen(function* () {
    yield* checkDocker
    yield* checkImage(config.image)
    yield* checkCa(config.paths.ca)
  })
