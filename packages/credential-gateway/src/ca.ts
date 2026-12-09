import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const opensslBin = existsSync('/usr/bin/openssl') ? '/usr/bin/openssl' : 'openssl'

export type Ca = { readonly certPem: string; readonly keyPem: string }

export type CaFiles = Ca & { readonly bundlePath: string }

const openssl = async (...args: string[]) => (await execFileAsync(opensslBin, args)).stdout

const ecKey = () => openssl('ecparam', '-genkey', '-name', 'prime256v1', '-noout')

const withTmpDir = async <A>(root: string, use: (dir: string) => Promise<A>): Promise<A> => {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(root, 'kurumi-ca-'))
  try {
    return await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const creating = new Map<string, Promise<CaFiles>>()

/** 同時に始まった Run が、互いの鍵や、走っている Run がマウントした束を書き換えないよう、1 つの dir では 1 度だけ作る */
export const ensureCa = (dir: string, tmpRoot: string): Promise<CaFiles> => {
  let pending = creating.get(dir)
  if (!pending) {
    pending = createCa(dir, tmpRoot)
    creating.set(dir, pending)
    pending.catch(() => creating.delete(dir))
  }
  return pending
}

const createCa = async (dir: string, tmpRoot: string): Promise<CaFiles> => {
  await mkdir(dir, { recursive: true })
  const keyPath = join(dir, 'ca.key')
  const certPath = join(dir, 'ca.crt')
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    await writeFile(keyPath, await ecKey(), { mode: 0o600 })
    await chmod(keyPath, 0o600)
    await withTmpDir(tmpRoot, async (tmp) => {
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
  return { certPem, keyPem: await readFile(keyPath, 'utf8'), bundlePath }
}

export const issueLeaf = (
  ca: Ca,
  hosts: readonly string[],
  tmpRoot: string,
): Promise<{ cert: string; key: string }> =>
  withTmpDir(tmpRoot, async (tmp) => {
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
      `subjectAltName=${hosts.map((h) => `${isIP(h) ? 'IP' : 'DNS'}:${h}`).join(',')}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`,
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
