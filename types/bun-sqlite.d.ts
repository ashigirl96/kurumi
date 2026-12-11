export interface AsyncTransactionCommitsAtFirstAwait {
  readonly 'do the awaited work first and pass the results in': never
}

declare module 'bun:sqlite' {
  interface Database {
    transaction(
      insideTransaction: (...args: never[]) => PromiseLike<unknown>,
    ): AsyncTransactionCommitsAtFirstAwait
  }
}
