import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { promisify } from 'node:util'

import { Data, Effect } from 'effect'

const execFileAsync = promisify(execFile)

// 常駐のときは PATH が最小なので、絶対 path の LibreSSL を先に使う。
const opensslBin = existsSync('/usr/bin/openssl') ? '/usr/bin/openssl' : 'openssl'

export const mitmHosts = ['api.anthropic.com', 'github.com', 'api.github.com'] as const

export class CaError extends Data.TaggedError('CaError')<{ readonly cause: unknown }> {}

export type Ca = { readonly certPem: string; readonly keyPem: string }

export type CaFiles = Ca & { readonly certPath: string; readonly bundlePath: string }

const openssl = async (...args: string[]) => (await execFileAsync(opensslBin, args)).stdout

const ecKey = () => openssl('ecparam', '-genkey', '-name', 'prime256v1', '-noout')

const withTmpDir = async <A>(use: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await mkdtemp(join(tmpdir(), 'kurumi-ca-'))
  try {
    return await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export const ensureCa = (dir: string): Effect.Effect<CaFiles, CaError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true })
      const keyPath = join(dir, 'ca.key')
      const certPath = join(dir, 'ca.crt')
      if (!existsSync(keyPath) || !existsSync(certPath)) {
        await writeFile(keyPath, await ecKey(), { mode: 0o600 })
        await chmod(keyPath, 0o600)
        await withTmpDir(async (tmp) => {
          const conf = join(tmp, 'ca.cnf')
          await writeFile(
            conf,
            '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=Kurumi Credential Gateway CA\n[ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n',
          )
          await openssl(
            'req',
            '-x509',
            '-new',
            '-key',
            keyPath,
            '-config',
            conf,
            '-days',
            '3650',
            '-out',
            certPath,
          )
        })
      }
      const certPem = await readFile(certPath, 'utf8')
      const bundlePath = join(dir, 'bundle.crt')
      await writeFile(bundlePath, `${rootCertificates.join('\n')}\n${certPem}`)
      return { certPem, keyPem: await readFile(keyPath, 'utf8'), certPath, bundlePath }
    },
    catch: (cause) => new CaError({ cause }),
  })

/** 3 つの宛先をまとめて載せた葉の証明書。起動ごとに作る。 */
export const issueLeaf = (ca: Ca): Promise<{ cert: string; key: string }> =>
  withTmpDir(async (tmp) => {
    const p = (name: string) => join(tmp, name)
    const key = await ecKey()
    await writeFile(p('leaf.key'), key)
    await writeFile(p('ca.key'), ca.keyPem)
    await writeFile(p('ca.crt'), ca.certPem)
    await writeFile(
      p('req.cnf'),
      '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Kurumi Credential Gateway\n',
    )
    await writeFile(
      p('leaf.ext'),
      `subjectAltName=${mitmHosts.map((h) => `DNS:${h}`).join(',')}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`,
    )
    await openssl(
      'req',
      '-new',
      '-key',
      p('leaf.key'),
      '-config',
      p('req.cnf'),
      '-out',
      p('leaf.csr'),
    )
    await openssl(
      'x509',
      '-req',
      '-in',
      p('leaf.csr'),
      '-CA',
      p('ca.crt'),
      '-CAkey',
      p('ca.key'),
      '-CAserial',
      p('ca.srl'),
      '-CAcreateserial',
      // 既定が SHA-1 の openssl があり、GnuTLS の git が insecure algorithm で拒む
      '-sha256',
      '-days',
      '365',
      '-extfile',
      p('leaf.ext'),
      '-out',
      p('leaf.crt'),
    )
    return { cert: await readFile(p('leaf.crt'), 'utf8'), key }
  })
