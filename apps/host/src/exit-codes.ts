import { Data, Effect } from 'effect'

export const exitCodes = {
  lock: 10,
  config: 11,
  docker: 12,
  image: 13,
  credential: 14,
  slackApp: 15,
  ca: 16,
  relay: 17,
} as const

export type StartupCheck = keyof typeof exitCodes

export class StartupFailure extends Data.TaggedError('StartupFailure')<{
  readonly check: StartupCheck
  readonly detail: string
}> {
  override get message() {
    return `startup check failed: ${this.check}: ${this.detail}`
  }
}

const firstLine = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e)
  return (
    text
      .split('\n')
      .find((l) => l.trim() !== '')
      ?.trim() ?? 'unknown error'
  )
}

export const failure = (check: StartupCheck, e: unknown) =>
  new StartupFailure({ check, detail: firstLine(e) })

/** main と試験の fixture が、起動の失敗を終了コードに替えるのに使う。 */
export const exitOnFailure = (e: StartupFailure) =>
  Effect.sync(() => {
    console.error(e.message)
    process.exit(exitCodes[e.check])
  })
