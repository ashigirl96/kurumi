#!/usr/bin/env bun
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Data, Effect, Schedule } from 'effect'
import { Argument, Command } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { plistOf } from './plist.ts'

class LaunchdError extends Data.TaggedError('LaunchdError')<{ readonly message: string }> {}

const names = ['host', 'web'] as const
type Name = (typeof names)[number]

const root = join(import.meta.dir, '../../..')
const domain = `gui/${process.getuid?.()}`
const agents = join(homedir(), 'Library/LaunchAgents')
const logs = join(homedir(), 'Library/Logs/kurumi')
const label = (name: Name) => `dev.kurumi.${name}`
const plistPath = (name: Name) => join(agents, `${label(name)}.plist`)
const logPath = (name: Name) => join(logs, `${name}.log`)
const target = (name: Name) => `${domain}/${label(name)}`
// 既定の port。Host と Web の main と同じ値で、install が先に塞がっていないかを見る
const apps = {
  host: { port: 7420, cwd: root, entry: join(root, 'apps/host/src/main.ts') },
  web: { port: 5173, cwd: join(root, 'apps/web'), entry: join(root, 'apps/web/src/server.ts') },
}

const exitCode = Effect.fnUntraced(function* (
  command: string,
  args: readonly string[],
  shown = true,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const stdio = shown ? 'inherit' : 'ignore'
  return yield* spawner.exitCode(ChildProcess.make(command, args, { stdout: stdio, stderr: stdio }))
})

const exec = (command: string, args: readonly string[]) =>
  exitCode(command, args).pipe(
    Effect.filterOrFail(
      (code) => code === 0,
      (code) => new LaunchdError({ message: `${command} ${args.join(' ')} exited with ${code}` }),
    ),
  )

const output = Effect.fnUntraced(function* (command: string, args: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return (yield* spawner.string(ChildProcess.make(command, args))).trim()
})

const loaded = (name: Name) =>
  Effect.map(exitCode('launchctl', ['print', target(name)], false), (code) => code === 0)

// bootout は Host が ExitTimeOut の間に Run を片付けている途中でも 36 で戻るので、登録が消えるまで待つ
const stop = Effect.fnUntraced(function* (name: Name) {
  if (!(yield* loaded(name))) return
  yield* exitCode('launchctl', ['bootout', target(name)]).pipe(
    Effect.filterOrFail(
      (code) => code === 0 || code === 36,
      (code) =>
        new LaunchdError({ message: `launchctl bootout ${target(name)} exited with ${code}` }),
    ),
  )
  yield* loaded(name).pipe(
    Effect.filterOrFail(
      (still) => !still,
      () => new LaunchdError({ message: `${label(name)} did not stop within 70 seconds` }),
    ),
    Effect.retry(Schedule.spaced('1 second').pipe(Schedule.upTo({ times: 70 }))),
  )
})

const start = Effect.fnUntraced(function* (name: Name) {
  if (!existsSync(plistPath(name)))
    return yield* new LaunchdError({ message: `${plistPath(name)} is missing; run install first` })
  if (yield* loaded(name)) return yield* exec('launchctl', ['kickstart', target(name)])
  return yield* exec('launchctl', ['bootstrap', domain, plistPath(name)])
})

// worktree は消えるので、そこを指す LaunchAgent はやがて起きられなくなる
const mainCheckout = output('git', ['-C', root, 'rev-parse', '--git-dir', '--git-common-dir']).pipe(
  Effect.filterOrFail(
    (dirs) => dirs.split('\n')[0] === dirs.split('\n')[1],
    () =>
      new LaunchdError({ message: `run this from the main checkout, not the worktree ${root}` }),
  ),
)

const portFree = (name: Name) =>
  output('lsof', ['-nP', `-iTCP:${apps[name].port}`, '-sTCP:LISTEN', '-t']).pipe(
    Effect.filterOrFail(
      (pids) => pids === '',
      (pids) =>
        new LaunchdError({
          message: `port ${apps[name].port} is taken by pid ${pids.replaceAll('\n', ' ')} (bun run ${name} in a terminal?); stop it and run install again`,
        }),
    ),
  )

const install = Effect.gen(function* () {
  yield* mainCheckout
  // launchd の PATH は /usr/bin:/bin:/usr/sbin:/sbin だけなので、Host が名前で呼ぶ docker の場所を足す
  const docker = dirname(Bun.which('docker') ?? '/usr/local/bin/docker')
  const path = [dirname(process.execPath), docker, '/usr/local/bin', '/opt/homebrew/bin']
    .concat(['/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    .join(':')
  for (const name of names) yield* stop(name)
  for (const name of names) yield* portFree(name)
  mkdirSync(agents, { recursive: true })
  mkdirSync(logs, { recursive: true })
  for (const name of names) {
    writeFileSync(
      plistPath(name),
      plistOf({
        label: label(name),
        program: [process.execPath, apps[name].entry],
        cwd: apps[name].cwd,
        env: { PATH: path, NODE_ENV: 'production' },
        log: logPath(name),
      }),
    )
    yield* exec('plutil', ['-lint', '-s', plistPath(name)])
  }
  for (const name of names) yield* exec('launchctl', ['bootstrap', domain, plistPath(name)])
  yield* Console.log(
    'installed. sign in once by opening ~/.kurumi/web.webloc, then bookmark http://localhost:5173',
  )
})

const nameArgument = Argument.Literals('name', names).pipe(Argument.withDescription('host or web'))

const launchd = Command.make('kurumi-launchd').pipe(
  Command.withDescription('Run the Host and the Web as launchd LaunchAgents from this checkout'),
  Command.withSubcommands([
    Command.make('install', {}, () => install).pipe(
      Command.withDescription('Write both plists, load them and start both (again)'),
    ),
    Command.make('uninstall', {}, () =>
      Effect.gen(function* () {
        for (const n of names) {
          yield* stop(n)
          rmSync(plistPath(n), { force: true })
        }
      }),
    ).pipe(Command.withDescription('Stop both and remove their plists; logs stay')),
    Command.make('status', {}, () =>
      Effect.gen(function* () {
        for (const n of names) {
          if (!(yield* loaded(n))) {
            yield* Console.log(`${label(n)}: not loaded`)
            continue
          }
          const lines = (yield* output('launchctl', ['print', target(n)])).split('\n')
          yield* Console.log(`${label(n)}:`)
          for (const line of lines.filter((l) => /^\t(state|pid|last exit code|runs) =/.test(l)))
            yield* Console.log(line)
        }
      }),
    ).pipe(Command.withDescription('Show the launchd state, pid and last exit code of both')),
    Command.make('start', { name: nameArgument }, ({ name }) => start(name)).pipe(
      Command.withDescription('Load one and start it'),
    ),
    Command.make('stop', { name: nameArgument }, ({ name }) => stop(name)).pipe(
      Command.withDescription('Stop one until the next login or start'),
    ),
    Command.make('restart', { name: nameArgument }, ({ name }) =>
      exec('launchctl', ['kickstart', '-k', target(name)]),
    ).pipe(Command.withDescription('Restart one; restarting the Host interrupts its Runs')),
    Command.make('logs', { name: nameArgument }, ({ name }) =>
      exec('tail', ['-n', '100', '-F', logPath(name)]),
    ).pipe(Command.withDescription('Follow the log of one')),
  ]),
)

launchd.pipe(
  Command.run({ version: '1.0.0' }),
  Effect.catchTag('LaunchdError', (e) =>
    Console.error(`kurumi-launchd: ${e.message}`).pipe(
      Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
    ),
  ),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
)
