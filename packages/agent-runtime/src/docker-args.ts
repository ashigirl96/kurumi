/** どの Sandbox のコンテナにも付ける守り。root は読むだけ、権限は無し、資源に上限がある */
export const hardeningArgs = (o: {
  readonly name: string
  readonly label: string
  readonly user: string
  readonly pids: number
  readonly memory: string
  readonly cpus: string
  readonly tmpfs: string
}): string[] => [
  '--rm',
  '--init',
  '--name',
  o.name,
  '--label',
  o.label,
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  o.user,
  '--pids-limit',
  String(o.pids),
  '--memory',
  o.memory,
  // --memory だけでは swap に逃げて上限にならない
  '--memory-swap',
  o.memory,
  '--cpus',
  o.cpus,
  '--read-only',
  '--tmpfs',
  o.tmpfs,
]

const dockerClientVariables = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']

/** docker の client の process に渡す環境のうち、docker を見つけて繋ぐための変数だけ */
export const dockerClientBaseEnv = (hostEnv: NodeJS.ProcessEnv = process.env) =>
  Object.fromEntries(
    dockerClientVariables.flatMap((key) => {
      const value = hostEnv[key]
      return value === undefined ? [] : [[key, value]]
    }),
  )
