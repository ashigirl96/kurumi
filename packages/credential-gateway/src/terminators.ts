import { type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'

import { type Ca, issueLeaf } from './ca.ts'

export type Terminator<Leg> = {
  readonly port: number
  /** 待ち受けへ繋いできた接続の、相手側の port から Turn と宛先を引く表 */
  readonly legs: Map<number, Leg>
}

const listen = (server: Server) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      if (a !== null && typeof a === 'object') resolve(a.port)
      else reject(new Error('no address'))
    })
  })

// 宛先ごとに待ち受けを持つのは、宛先の名前だけの葉を出すため。Bun.serve は path を畳んで渡すので使わない。
export const makeTerminators = <Leg>(
  ca: Ca,
  onRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    leg: Leg | undefined,
  ) => void | Promise<void>,
  issue: typeof issueLeaf = issueLeaf,
) => {
  const started = new Map<string, Promise<Terminator<Leg>>>()
  const servers: Server[] = []

  const start = async (host: string): Promise<Terminator<Leg>> => {
    const leaf = await issue(ca, [host])
    const legs = new Map<number, Leg>()
    const server = createServer(
      { cert: leaf.cert, key: leaf.key, keepAliveTimeout: 255_000, requestTimeout: 0 },
      async (req, res) => {
        try {
          await onRequest(req, res, legs.get(req.socket.remotePort ?? -1))
        } catch {
          if (res.headersSent) res.destroy()
          else res.writeHead(400, { connection: 'close' }).end()
        }
      },
    )
    servers.push(server)
    return { port: await listen(server), legs }
  }

  return {
    /** 初めての宛先で待ち受けを起こし、持ち続ける。同時の初回は 1 回にまとめる */
    open: (host: string) => {
      let t = started.get(host)
      if (!t) {
        t = start(host)
        started.set(host, t)
        t.catch(() => started.delete(host))
      }
      return t
    },
    stop: () => {
      for (const s of servers) {
        s.close()
        s.closeAllConnections()
      }
    },
  }
}
