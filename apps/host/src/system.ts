export type Run = {
  readonly cmd: readonly string[]
  readonly cwd?: string | undefined
  /** process.env の上に重ねる。undefined の変数は子に渡さない */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** 端末にそのまま流す。stdout と stderr は空で返る */
  readonly inherit?: true | undefined
}

export type System = {
  readonly run: (r: Run) => Promise<{ code: number; stdout: string; stderr: string }>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  /** 新しい release に写す bun */
  readonly bun: string
}

export const realSystem: System = {
  run: async ({ cmd, cwd, env, inherit }) => {
    const proc = Bun.spawn([...cmd], {
      cwd,
      env: { ...process.env, ...env },
      stdin: inherit ? 'inherit' : 'ignore',
      stdout: inherit ? 'inherit' : 'pipe',
      stderr: inherit ? 'inherit' : 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      inherit ? '' : new Response(proc.stdout).text(),
      inherit ? '' : new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout, stderr }
  },
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  bun: process.execPath,
}
