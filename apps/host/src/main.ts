import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime } from '@effect/platform-bun'
import { hostTokenPath, kurumiHome } from '@kurumi/host-api'
import { Config, Effect, Layer, Option } from 'effect'

import { serverLayer } from './server.ts'

const codeOf = (e: unknown) => (e instanceof Error && 'code' in e ? e.code : undefined)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return codeOf(e) === 'EPERM'
  }
}

/** 1 つの Kurumi Home に Host は 1 つ。起動時の片付けとトークンの書き込みが、動いている Host の Run とトークンを壊さないようにする */
const claimHome = (home: string) => {
  const path = join(home, 'host.pid')
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 })
      process.once('exit', () => rmSync(path, { force: true }))
      return
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e
    }
    const pid = Number(readFileSync(path, 'utf8'))
    // shortcut: 落ちた Host の pid を別のプロセスが使い回していると起動を断る。そのときは host.pid を消す
    if (Number.isInteger(pid) && pid > 0 && alive(pid))
      throw new Error(`a Host (pid ${pid}) already uses ${home}`)
    rmSync(path, { force: true })
  }
}

const options = Effect.gen(function* () {
  const port = yield* Config.Port('KURUMI_HOST_PORT').pipe(Config.withDefault(7420))
  const home = kurumiHome(process.env, homedir())
  const webOrigin = yield* Config.String('KURUMI_WEB_ORIGIN').pipe(Config.option)
  const token = randomBytes(32).toString('hex')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  claimHome(home)
  const webOrigins = Option.match(webOrigin, {
    onNone: () => ['http://localhost:5173', 'http://127.0.0.1:5173'],
    onSome: (origin) => [origin],
  })
  return { port, home, webOrigins, token }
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
