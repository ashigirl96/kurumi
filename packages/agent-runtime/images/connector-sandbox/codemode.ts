import { readFileSync } from 'node:fs'

import { Codemode, discoverPlugins, loadPluginFromPath } from '@shiftlabs/codemode'

import { type Engine, run } from './wire.ts'

type Io = Parameters<Engine['invoke']>[2]
type Reply = Awaited<ReturnType<Io['request']>>

const [mode, name, dir] = process.argv.slice(2)
if ((mode !== 'run' && mode !== 'declare') || !name || !/^[a-z0-9-]+$/.test(name)) {
  console.error('usage: codemode.ts run|declare <connector>')
  process.exit(2)
}

// 外から足した Connector は、固定した木（`dir`）の唯一の依存だけを読み込む。同梱の一覧は見ない
const loadAdded = async (root: string) => {
  const manifest = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const [only, ...rest] = Object.keys(manifest.dependencies ?? {})
  if (only === undefined || rest.length > 0) {
    console.error('a connector tree holds exactly one dependency')
    process.exit(2)
  }
  return [await loadPluginFromPath(`${root}/node_modules/${only}`)] as any[]
}

const plugins =
  dir === undefined
    ? ((await discoverPlugins(null, {
        builtinAllowlist: new Set([name]),
        userDir: '/nonexistent',
      })) as any[])
    : await loadAdded(dir)
const plugin = plugins.find((p) => p.name === name)
if (!plugin) {
  console.error(`no connector named ${name}`)
  process.exit(2)
}

const declaration = () => {
  const d = plugin.credential?.({})
  const method = d?.type?.methods?.[d.method]
  const auth = method?.authentication
  const placement = auth?.placements?.[0]
  return {
    connector: name,
    auth:
      auth === undefined || auth.kind === 'none'
        ? { kind: 'none' }
        : auth.kind === 'static' &&
            auth.parts.length === 1 &&
            auth.placements.length === 1 &&
            placement.in === 'header'
          ? {
              kind: 'header',
              header: String(placement.name).toLowerCase(),
              prefix: placement.prefix ?? '',
            }
          : auth.kind === 'oauth2' && auth.renewal === 'refresh' && plugin.oauth?.scopes
            ? { kind: 'oauth', scopes: plugin.oauth.scopes as string[] }
            : {
                kind: 'unsupported',
                reason: auth.renewal ? `${auth.kind} ${auth.renewal}` : `${auth.kind}`,
              },
    targets: Object.fromEntries(
      Object.entries((method?.targets ?? {}) as Record<string, any>)
        .filter(([, t]) => !t.socket)
        .map(([key, t]) => [
          key,
          {
            baseUrl: String(t.baseUrl),
            methods: t.methods as string[],
            headers: ((t.allowedHeaders ?? []) as string[]).map((h) => h.toLowerCase()),
          },
        ]),
    ),
  }
}

if (mode === 'declare') {
  process.stdout.write(`${JSON.stringify(declaration())}\n`)
  process.exit(0)
}

const live = new Map<string, (r: unknown) => Promise<Reply>>()

const codemode = Codemode.create({
  plugins,
  connectionProvider: {
    async resolve({ plugin: p }: { plugin: string }) {
      const c = { name: `${p}-public`, plugin: p, config: {} }
      return { read: async () => c, update: async () => c }
    },
  },
  credentialBroker: ({ context }: { context?: unknown }) => ({
    request: async (r: any) => {
      const send = live.get((context as { callId?: string } | undefined)?.callId ?? '')
      if (!send) throw new Error('no live call')
      const body =
        r.body === undefined
          ? undefined
          : Buffer.from(
              typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body,
            ).toString('base64')
      const reply = await send({
        target: r.target,
        method: r.method ?? 'GET',
        path: r.path,
        headers: r.headers ?? {},
        ...(body === undefined ? {} : { body64: body }),
        ...(r.retry === 'never' ? { retry: 'never' } : {}),
      })
      if (reply.kind === 'refused')
        throw new Error(`refused: ${reply.refusal.kind}: ${reply.refusal.message}`)
      if (reply.kind === 'unknown') throw new Error('the result of the request is unknown')
      return new Response(Buffer.from(reply.body64, 'base64'), {
        status: reply.status,
        headers: reply.headers.map(([k, v]) => [k, v] as [string, string]),
      })
    },
    probe: async () => ({ status: 'unverified' }) as never,
  }),
})

const actions = () => codemode.actions() as any[]
const literal = (v: unknown) => `JSON.parse(${JSON.stringify(JSON.stringify(v ?? {}))})`

const execute = async (code: string, io: Io) => {
  live.set(io.call, io.request as never)
  try {
    // 時間は Host の computeMs だけが測る。Codemode の時計は、Host が要求を持つ間（承認待ち）も進んでしまう
    const r = await codemode.execute(code, {
      context: { callId: io.call },
      timeoutMs: 0,
      outputDir: io.outDir,
    })
    if (r.error) throw new Error(String(r.error).split('\n')[0])
    return r.result
  } finally {
    live.delete(io.call)
  }
}

const engine: Engine = {
  list: async () =>
    actions().map((a) => ({
      action: `${a.plugin}.${a.action}`,
      description: String(a.description ?? ''),
    })),
  describe: async (action) => {
    const a = actions().find((x) => `${x.plugin}.${x.action}` === action)
    return (
      a && {
        action,
        description: String(a.description ?? ''),
        input: a.inputSchema ?? {},
        output: null,
      }
    )
  },
  invoke: async (action, input, io) => {
    // 名前は actions() にあるものだけを式に入れる。入力はデータとして符号化する
    if (!actions().some((a) => `${a.plugin}.${a.action}` === action))
      throw new Error(`unknown action ${action}`)
    return await execute(`return await ${action}(${literal(input)})`, io)
  },
  run: (script, input, io) => execute(`const input = ${literal(input)};\n${script}`, io),
}

await run(engine)
