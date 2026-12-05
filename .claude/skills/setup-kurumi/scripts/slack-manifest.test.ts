import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, 'slack-manifest.sh')

let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const executable = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** 偽の kurumi-op・curl・kurumi で delete を流す。`oauthClients` は `oauth-client list` の Client の id */
const runDelete = (o: {
  app: string
  oauthClients: readonly string[] | 'unreadable'
  vault?: 'unreadable'
}) => {
  dir = mkdtempSync(join(tmpdir(), 'slack-manifest-'))
  const items = [
    {
      id: 'i1',
      fields: [
        { label: 'app-id', value: 'A-SHARED' },
        { label: 'client-id', value: '111.222' },
      ],
    },
    {
      id: 'i2',
      fields: [
        { label: 'app-id', value: 'A-OTHER' },
        { label: 'client-id', value: '333.444' },
      ],
    },
    { id: 'i3', fields: [{ label: 'access-token', value: 'x' }] },
  ]
  writeFileSync(join(dir, 'items.json'), JSON.stringify(items))
  executable(
    join(dir, 'kurumi-op'),
    `case "$1 $2" in
  "item list") ${o.vault === 'unreadable' ? 'exit 1' : `jq -c '[.[] | {id}]' "${dir}/items.json"`} ;;
  "item get") jq -c '.[]' "${dir}/items.json" ;;
  "read op://Kurumi/cfg/access-token") echo xoxe-config ;;
  *) echo "unexpected kurumi-op $*" >&2; exit 1 ;;
esac`,
  )
  executable(join(dir, 'curl'), `printf '%s\\n' "$*" >>"${dir}/curl.log"; echo '{"ok":true}'`)
  executable(
    join(dir, 'kurumi'),
    o.oauthClients === 'unreadable'
      ? 'echo "no connection store yet" >&2; exit 1'
      : o.oauthClients.map((id) => `printf 'c\\t${id}\\tsecret\\ta\\tt\\t\\n'`).join('\n'),
  )
  const r = Bun.spawnSync(['sh', script, 'cfg', 'delete', o.app], {
    env: { PATH: `${dir}:${process.env['PATH']}`, KURUMI_CLI: join(dir, 'kurumi') },
  })
  const log = join(dir, 'curl.log')
  return {
    code: r.exitCode,
    err: r.stderr.toString(),
    deleted: existsSync(log) && readFileSync(log, 'utf8').includes('apps.manifest.delete'),
  }
}

describe('slack-manifest.sh delete', () => {
  test('refuses an app whose Client id is an OAuth Client of the Kurumi Home, without calling Slack', () => {
    const r = runDelete({ app: 'A-SHARED', oauthClients: ['999.000', '111.222'] })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('111.222')
    expect(r.deleted).toBe(false)
  })

  test('deletes an app whose Client id is not an OAuth Client of the Kurumi Home', () => {
    const r = runDelete({ app: 'A-OTHER', oauthClients: ['111.222'] })
    expect(r.code).toBe(0)
    expect(r.deleted).toBe(true)
  })

  test('refuses when the OAuth Clients of the Kurumi Home cannot be read', () => {
    const r = runDelete({ app: 'A-OTHER', oauthClients: 'unreadable' })
    expect(r.code).not.toBe(0)
    expect(r.deleted).toBe(false)
  })

  test('refuses when the vault cannot be read', () => {
    const r = runDelete({ app: 'A-OTHER', oauthClients: ['111.222'], vault: 'unreadable' })
    expect(r.code).not.toBe(0)
    expect(r.deleted).toBe(false)
  })
})
