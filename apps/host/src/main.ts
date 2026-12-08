import { dlopen, FFIType } from 'bun:ffi'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { BunRuntime } from '@effect/platform-bun'
import { hostTokenPath, kurumiHome } from '@kurumi/host-api'
import { Config, Effect, Layer, Option } from 'effect'

import { deniedHostsPath } from './denied-hosts.ts'
import { hostLockPath } from './home.ts'
import { serverLayer } from './server.ts'

/** OS がプロセスの終わりに外す錠なので、落ちた Host の錠は残らず、同時に起こした Host もどちらか 1 つしか取れない */
const lockHome = (home: string) => {
  const libc = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
  const LOCK_EX = 2
  const LOCK_NB = 4
  const fd = openSync(hostLockPath(home), 'a', 0o600)
  if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0)
    throw new Error(`another Host already uses ${home}`)
}

const options = Effect.gen(function* () {
  const port = yield* Config.Port('KURUMI_HOST_PORT').pipe(Config.withDefault(7420))
  const configured = kurumiHome(process.env, homedir())
  const webOrigin = yield* Config.String('KURUMI_WEB_ORIGIN').pipe(Config.option)
  const token = randomBytes(32).toString('hex')
  mkdirSync(configured, { recursive: true, mode: 0o700 })
  // Docker の名札は Kurumi Home のパスの文字列で照合するので、同じディレクトリは同じ綴りにする
  const home = realpathSync(configured)
  lockHome(home)
  const webOrigins = Option.match(webOrigin, {
    onNone: () => ['http://localhost:5173', 'http://127.0.0.1:5173'],
    onSome: (origin) => [origin],
  })
  return { port, home, deniedHostsFile: deniedHostsPath(process.env, homedir()), webOrigins, token }
})

/** port を取れずに落ちた 2 つ目の Host が、動いている Host のトークンを上書きしないよう、bind の後に書く */
const writeToken = ({ home, token }: { home: string; token: string }) =>
  Effect.sync(() => {
    writeFileSync(hostTokenPath(home), token, { mode: 0o600 })
    chmodSync(hostTokenPath(home), 0o600)
  })

Layer.launch(
  Layer.unwrap(Effect.map(options, (o) => serverLayer(o).pipe(Layer.tap(() => writeToken(o))))),
).pipe(BunRuntime.runMain)
