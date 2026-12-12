import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { templates } from '@kurumi/connections/model'
import type {
  Action,
  Connection,
  Grant,
  Occurrence,
  Remark,
  Reply,
  Request,
  RequestStatus,
  Run,
  Schedule,
  ScheduleDetail,
  HostStatus,
  Agent,
  Session,
  SessionDetail,
  Template,
} from '@kurumi/host-api'
import { fakeDocker } from '@kurumi/host/testing'

type Answer = { readonly status?: number; readonly body?: unknown }
type Route = Answer | ((body: unknown) => Answer)

const fakeHost = (routes: Record<string, Route>) => {
  const token = 'fake-host-token'
  const home = mkdtempSync(join(tmpdir(), 'kurumi-cli-home-'))
  writeFileSync(join(home, 'host-token'), `${token}\n`)
  const requests: { route: string; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      if (request.headers.get('authorization') !== `Bearer ${token}`)
        return new Response(null, { status: 403 })
      const { pathname, search } = new URL(request.url)
      const route = `${request.method} ${pathname}`
      const text = await request.text()
      // HttpApi のクライアントは省いた欄を null で送るので、欄が無いものとして読む
      const body: unknown =
        text === '' ? undefined : JSON.parse(text, (_, v: unknown) => (v === null ? undefined : v))
      requests.push({ route: `${route}${search}`, body })
      const found = routes[route]
      if (found === undefined) return new Response(null, { status: 404 })
      const { status = 200, body: answer } = typeof found === 'function' ? found(body) : found
      return answer === undefined
        ? new Response(null, { status })
        : Response.json(answer, { status })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    home,
    requests,
    [Symbol.asyncDispose]: async () => {
      await server.stop(true)
      rmSync(home, { recursive: true, force: true })
    },
  }
}

const kurumi = async (
  args: string[],
  {
    stdin = '',
    url,
    home,
  }: { readonly stdin?: string; readonly url: string; readonly home: string },
) => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
    env: { ...process.env, KURUMI_HOST_URL: url, KURUMI_HOME: home },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

const inOrder = (...answers: Answer[]): Route => {
  let calls = 0
  return () => answers[Math.min(calls++, answers.length - 1)]!
}

const at = Date.parse('2026-12-01T00:00:00Z')
const iso = '2026-12-01T00:00:00.000Z'

const reply = (over: Partial<Reply> = {}): Reply => ({
  _tag: 'reply',
  id: 'rp-1',
  runId: 'run-1',
  createdAt: at,
  ok: true,
  text: 'the answer',
  requestIds: ['m-1'],
  ...over,
})

const run = (over: Partial<Run> = {}): Run => ({
  id: 'run-1',
  sessionId: 's-1',
  startedAt: at,
  status: { _tag: 'succeeded' },
  replies: [],
  remarks: [],
  results: [],
  events: [],
  toolCalls: [],
  ...over,
})

const message = (status: RequestStatus, over: Partial<Request> = {}): Request => ({
  _tag: 'request',
  id: 'm-1',
  sessionId: 's-1',
  origin: { _tag: 'user' },
  text: 'hello',
  receivedAt: at,
  status,
  ...over,
})

const morning: Schedule = {
  id: 'sch-1',
  name: 'morning',
  agent: 'default',
  prompt: 'check the inbox',
  rule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
  maxLatenessMs: 3_600_000,
  status: 'active',
  next: [Date.parse('2026-12-10T00:00:00Z'), Date.parse('2026-12-11T00:00:00Z')],
  createdAt: at,
  updatedAt: at,
}

const github: Connection = {
  name: 'github',
  plugin: { name: 'github' },
  destinations: [
    { host: 'github.com', port: 443, attach: { kind: 'basic', username: 'x-access-token' } },
    {
      host: 'api.github.com',
      port: 443,
      attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
    },
  ],
}

const anthropic: Connection = {
  name: 'anthropic',
  destinations: [
    {
      host: 'api.anthropic.com',
      port: 443,
      attach: { kind: 'header', header: 'x-api-key', prefix: '' },
    },
  ],
}

test('status は Host の状態を 1 行に 1 つ出す。Kurumi Home のトークンを付けて要求する', async () => {
  await using host = fakeHost({
    'GET /api/status': {
      body: {
        startedAt: at,
        home: '/kurumi-home',
        pid: 4242,
        runningRuns: 1,
        leftoverSandboxes: 'unknown',
      } satisfies HostStatus,
    },
  })
  expect(await kurumi(['status'], host)).toEqual({
    code: 0,
    err: '',
    out: `home\t/kurumi-home\npid\t4242\nstarted\t${iso}\nrunning runs\t1\nleftover sandboxes\tunknown\n`,
  })
})

test('connection add は秘密を標準入力から読んで要求の本文に載せ、名前を省くと本文にも載せない', async () => {
  await using host = fakeHost({
    'POST /api/connections': {
      status: 201,
      body: { ...github, name: 'work' } satisfies Connection,
    },
  })
  const named = await kurumi(['connection', 'add', 'github', '--name', 'work'], {
    ...host,
    stdin: 'github_pat_abc\n',
  })
  expect(named).toMatchObject({ code: 0, out: 'added work\n' })
  await kurumi(['connection', 'add', 'anthropic'], { ...host, stdin: 'sk-ant-oat-abc' })
  expect(host.requests).toEqual([
    {
      route: 'POST /api/connections',
      body: { template: 'github', name: 'work', secret: 'github_pat_abc' },
    },
    { route: 'POST /api/connections', body: { template: 'anthropic', secret: 'sk-ant-oat-abc' } },
  ])
})

test('connection replace は秘密を標準入力から読んで要求の本文に載せ、応答にも出力にも秘密を出さない', async () => {
  await using host = fakeHost({
    'PUT /api/connections/work/credential': {
      body: { ...github, name: 'work' } satisfies Connection,
    },
  })
  const replaced = await kurumi(['connection', 'replace', 'work'], {
    ...host,
    stdin: 'github_pat_new\n',
  })
  expect(replaced).toEqual({ code: 0, err: '', out: 'replaced the credential of work\n' })
  expect(host.requests).toEqual([
    { route: 'PUT /api/connections/work/credential', body: { secret: 'github_pat_new' } },
  ])
})

test('connection list と templates は、1 行に 1 つ、タブで区切って出す', async () => {
  await using host = fakeHost({
    'GET /api/connections': {
      body: [github, anthropic, { ...github, name: 'work' }] satisfies Connection[],
    },
    'GET /api/templates': {
      body: [
        { name: 'anthropic', destinations: anthropic.destinations, secretPrefix: 'sk-ant-oat' },
        {
          name: 'github',
          destinations: github.destinations,
          secretPrefix: 'github_pat_',
          plugin: 'github',
        },
      ] satisfies Template[],
    },
  })
  expect((await kurumi(['connection', 'list'], host)).out).toBe(
    'github\tgithub.com:443 api.github.com:443\tgithub\nanthropic\tapi.anthropic.com:443\t-\nwork\tgithub.com:443 api.github.com:443\tgithub\n',
  )
  expect((await kurumi(['connection', 'templates'], host)).out).toBe(
    'anthropic\tapi.anthropic.com:443\t-\ngithub\tgithub.com:443 api.github.com:443\tgithub\n',
  )
})

test('connection remove は、名前を道に入れて送り、結果を 1 行で出す', async () => {
  await using host = fakeHost({ 'DELETE /api/connections/github': { status: 204 } })
  expect((await kurumi(['connection', 'remove', 'github'], host)).out).toBe('removed github\n')
  expect(host.requests).toEqual([{ route: 'DELETE /api/connections/github', body: undefined }])
})

const githubGrant: Grant = {
  connection: 'github',
  destinations: github.destinations,
  plugin: { name: 'github', enabled: true },
}

test('grant list は、1 行に 1 つ、タブで区切り、Plugin を無効にした Grant を示す', async () => {
  await using host = fakeHost({
    'GET /api/grants': {
      body: [
        githubGrant,
        { ...githubGrant, connection: 'work', plugin: { name: 'github', enabled: false } },
        { connection: 'anthropic', destinations: anthropic.destinations },
      ] satisfies Grant[],
    },
  })
  expect((await kurumi(['grant', 'list'], host)).out).toBe(
    'github\tgithub.com:443 api.github.com:443\tgithub\nwork\tgithub.com:443 api.github.com:443\tgithub (disabled)\nanthropic\tapi.anthropic.com:443\t-\n',
  )
})

test('grant add・remove は Agent を指さなければ Agent を送らず、grant plugin の enable・disable は Connection の名前を道に入れて送る', async () => {
  await using host = fakeHost({
    'POST /api/grants': { status: 201, body: githubGrant satisfies Grant },
    'DELETE /api/grants/github': { status: 204 },
    'PUT /api/grants/github/plugin/enabled': { body: githubGrant satisfies Grant },
  })
  expect((await kurumi(['grant', 'add', 'github'], host)).out).toBe('granted github\n')
  expect((await kurumi(['grant', 'remove', 'github'], host)).out).toBe(
    'removed the Grant of github\n',
  )
  expect((await kurumi(['grant', 'plugin', 'disable', 'github'], host)).out).toBe(
    'disabled plugin github of github\n',
  )
  expect((await kurumi(['grant', 'plugin', 'enable', 'github'], host)).out).toBe(
    'enabled plugin github of github\n',
  )
  expect(host.requests).toEqual([
    { route: 'POST /api/grants', body: { connection: 'github' } },
    { route: 'DELETE /api/grants/github', body: undefined },
    { route: 'PUT /api/grants/github/plugin/enabled', body: { enabled: false } },
    { route: 'PUT /api/grants/github/plugin/enabled', body: { enabled: true } },
  ])
})

test('--agent は、grant と action の操作に Agent の名前をそのまま渡し、Default Agent を CLI は決めない', async () => {
  await using host = fakeHost({
    'GET /api/grants': { body: [] },
    'POST /api/grants': { status: 201, body: githubGrant satisfies Grant },
    'DELETE /api/grants/github': { status: 204 },
    'PUT /api/grants/github/plugin/enabled': { body: githubGrant satisfies Grant },
    'GET /api/actions': { body: [] },
  })
  for (const args of [
    ['grant', 'list', '--agent', 'work'],
    ['grant', 'add', 'github', '--agent', 'work'],
    ['grant', 'remove', 'github', '--agent', 'work'],
    ['grant', 'plugin', 'enable', 'github', '--agent', 'work'],
    ['action', 'list', '--agent', 'work'],
  ])
    expect((await kurumi(args, host)).code).toBe(0)
  expect(host.requests).toEqual([
    { route: 'GET /api/grants?agent=work', body: undefined },
    { route: 'POST /api/grants', body: { connection: 'github', agent: 'work' } },
    { route: 'DELETE /api/grants/github?agent=work', body: undefined },
    { route: 'PUT /api/grants/github/plugin/enabled', body: { enabled: true, agent: 'work' } },
    { route: 'GET /api/actions?agent=work', body: undefined },
  ])
})

test('agent list は Agent を 1 行に 1 つ、Default Agent を示して出し、create と default は名前を送る', async () => {
  const work = { name: 'work', createdAt: at, default: true } satisfies Agent
  await using host = fakeHost({
    'GET /api/agents': {
      body: [{ name: 'default', createdAt: at, default: false }, work] satisfies Agent[],
    },
    'POST /api/agents': { status: 201, body: { ...work, default: false } satisfies Agent },
    'PUT /api/agents/default': { body: work },
    'DELETE /api/agents/old': { status: 204, body: undefined },
  })
  expect((await kurumi(['agent', 'list'], host)).out).toBe(
    `default\t-\t${iso}\nwork\tdefault\t${iso}\n`,
  )
  expect((await kurumi(['agent', 'create', 'work'], host)).out).toBe('created work\n')
  expect((await kurumi(['agent', 'default', 'work'], host)).out).toBe('default Agent is work\n')
  expect((await kurumi(['agent', 'delete', 'old'], host)).out).toBe('deleted old\n')
  expect(host.requests.slice(1)).toEqual([
    { route: 'POST /api/agents', body: { name: 'work' } },
    { route: 'PUT /api/agents/default', body: { name: 'work' } },
    { route: 'DELETE /api/agents/old', body: undefined },
  ])
})

test('session list --agent は Agent で絞り、send --agent は新しい Session の Agent を名前のまま送り、省けば送らない', async () => {
  await using host = fakeHost({
    'GET /api/sessions': { body: [] },
    'POST /api/messages': { status: 202, body: accepted },
  })
  await kurumi(['session', 'list', '--agent', 'work'], host)
  await kurumi(['send', '--detach', '--agent', 'work', 'hi'], host)
  await kurumi(['send', '--detach', 'hi'], host)
  expect(host.requests).toEqual([
    { route: 'GET /api/sessions?agent=work', body: undefined },
    { route: 'POST /api/messages', body: { text: 'hi', agent: 'work' } },
    { route: 'POST /api/messages', body: { text: 'hi' } },
  ])
})

test('grant と connection add の説明は、Plugin を無効にしても Credential は使えることと、add が Grant を作らないことを示す', async () => {
  await using host = fakeHost({})
  expect((await kurumi(['grant', 'plugin', '--help'], host)).out).toContain(
    'A disabled Plugin still lets the Agent use the Credential',
  )
  expect((await kurumi(['connection', 'add', '--help'], host)).out).toContain('grants nothing')
})

test('action list は、Action を 1 行に 1 つ、タブで区切って出す', async () => {
  await using host = fakeHost({
    'GET /api/actions': {
      body: [
        { plugin: 'github', action: 'issue.get', access: 'read', description: 'Get an issue' },
        { plugin: 'kurumi', action: 'schedules.add', access: 'write', description: 'Add' },
      ] satisfies Action[],
    },
  })
  expect((await kurumi(['action', 'list'], host)).out).toBe(
    'github\tissue.get\tread\tGet an issue\nkurumi\tschedules.add\twrite\tAdd\n',
  )
})

test('session list は、動いている Run があればその id を、無ければ - を出す', async () => {
  await using host = fakeHost({
    'GET /api/sessions': {
      body: [
        { id: 's-2', createdAt: at, agent: 'work', runningRunId: 'run-2' },
        { id: 's-1', createdAt: at, agent: 'default' },
      ] satisfies Session[],
    },
  })
  expect((await kurumi(['session', 'list'], host)).out).toBe(
    `s-2\twork\t${iso}\trun-2\ns-1\tdefault\t${iso}\t-\n`,
  )
})

test('session show は、Request・Reply・Remark を記録の順に、Occurrence の Request はその出どころと一緒に、Run をその後に出し、古い Agent Sandbox を出す', async () => {
  const scheduled = reply({ id: 'rp-0', requestIds: ['q-0'], text: 'scheduled\n answer' })
  const fromSchedule = (scheduleRemoved: boolean) =>
    message(
      { _tag: 'answered', runId: 'run-1', replyId: 'rp-0' },
      {
        id: scheduleRemoved ? 'q-9' : 'q-0',
        text: 'say\n  hi',
        origin: {
          _tag: 'occurrence',
          scheduleId: 'sch-1',
          scheduleName: 'morning',
          scheduledAt: at,
          occurrenceId: 'occ-1',
          scheduleRemoved,
        },
      },
    )
  const answered = reply({ requestIds: ['m-1', 'm-2'] })
  const failed = reply({ id: 'rp-2', requestIds: ['m-3'], ok: false, error: 'error_max_turns' })
  const occurrenceRun = run({
    occurrence: { id: 'occ-1', scheduleId: 'sch-1' },
    replies: [scheduled],
  })
  const detail: SessionDetail = {
    session: { id: 's-1', createdAt: at, agent: 'default' },
    messages: [
      fromSchedule(false),
      scheduled,
      message({ _tag: 'answered', runId: 'run-1', replyId: 'rp-1' }, { reply: answered }),
      { _tag: 'remark', id: 'rm-1', runId: 'run-1', createdAt: at, text: 'looking\n into it' },
      message(
        { _tag: 'answered', runId: 'run-1', replyId: 'rp-1' },
        { id: 'm-2', text: 'second', reply: answered },
      ),
      answered,
      message({ _tag: 'answered', runId: 'run-1', replyId: 'rp-2' }, { id: 'm-3', text: 'third' }),
      failed,
      message({ _tag: 'delivered', runId: 'run-2' }, { id: 'm-4', text: 'fourth' }),
      message({ _tag: 'pending', scheduled: true }, { id: 'm-5', text: 'fifth' }),
      message({ _tag: 'pending', scheduled: false }, { id: 'm-6', text: 'sixth' }),
      message({ _tag: 'unanswered', runId: 'run-2' }, { id: 'm-7', text: 'seventh' }),
      fromSchedule(true),
    ],
    runs: [occurrenceRun],
    staleSandbox: true,
  }
  await using host = fakeHost({
    'GET /api/sessions/s-1': { body: detail },
    'GET /api/sessions/s-2': {
      body: {
        session: { id: 's-2', createdAt: at, agent: 'work', runningRunId: 'run-9' },
        messages: [],
        runs: [],
        staleSandbox: false,
      } satisfies SessionDetail,
    },
  })
  expect((await kurumi(['session', 'show', 's-1'], host)).out).toBe(
    [
      'id\ts-1',
      'agent\tdefault',
      'running\t-',
      'stale sandbox\tyes',
      `created\t${iso}`,
      '',
      `q-0\tanswered by reply rp-0, from schedule morning (sch-1) scheduled for ${iso}\tsay hi`,
      'rp-0\treply to q-0\tscheduled answer',
      'm-1\tanswered by reply rp-1\thello',
      'rm-1\tremark from run run-1\tlooking into it',
      'm-2\tanswered by reply rp-1\tsecond',
      'rp-1\treply to m-1, m-2\tthe answer',
      'm-3\tanswered by reply rp-2\tthird',
      'rp-2\tfailed reply (error_max_turns) to m-3\tthe answer',
      'm-4\thanded to run run-2 (the agent may not have read it yet)\tfourth',
      'm-5\tpending\tfifth',
      'm-6\tpending (no run is scheduled)\tsixth',
      'm-7\tunanswered\tseventh',
      `q-9\tanswered by reply rp-0, from schedule morning (sch-1) scheduled for ${iso}, which was removed\tsay hi`,
      '',
      `run-1\tsucceeded\t${iso}\t1 replies\toccurrence occ-1 of schedule sch-1`,
      '',
    ].join('\n'),
  )
  expect((await kurumi(['session', 'show', 's-2'], host)).out).toBe(
    `id\ts-2\nagent\twork\nrunning\trun-9\nstale sandbox\tno\ncreated\t${iso}\n\n`,
  )
})

test('session remove は、消した Session の id を出す', async () => {
  await using host = fakeHost({ 'DELETE /api/sessions/s-1': { status: 204 } })
  expect(await kurumi(['session', 'remove', 's-1'], host)).toMatchObject({
    code: 0,
    out: 'removed s-1\n',
  })
})

test('message show は、状態と、返事済みなら Reply の成否と文を出す', async () => {
  await using host = fakeHost({
    'GET /api/messages/m-ok': {
      body: message(
        { _tag: 'answered', runId: 'run-1', replyId: 'rp-1' },
        { id: 'm-ok', reply: reply() },
      ),
    },
    'GET /api/messages/m-failed': {
      body: message(
        { _tag: 'answered', runId: 'run-1', replyId: 'rp-1' },
        {
          id: 'm-failed',
          reply: reply({ ok: false, error: 'error_max_turns', text: 'turn limit' }),
        },
      ),
    },
    'GET /api/messages/m-held': {
      body: message({ _tag: 'delivered', runId: 'run-3' }, { id: 'm-held' }),
    },
  })
  expect((await kurumi(['message', 'show', 'm-ok'], host)).out).toBe(
    'id\tm-ok\nsession\ts-1\nstatus\tanswered by reply rp-1\nrun\trun-1\nreply\tok\n\nthe answer\n',
  )
  expect((await kurumi(['message', 'show', 'm-failed'], host)).out).toContain(
    'reply\tfailed: error_max_turns\n\nturn limit\n',
  )
  expect((await kurumi(['message', 'show', 'm-held'], host)).out).toBe(
    'id\tm-held\nsession\ts-1\nstatus\thanded to run run-3 (the agent may not have read it yet)\nrun\trun-3\n',
  )
})

test('run list は新しい順の Run を 1 行ずつ出し、show は JSON で、cancel は止めた Run の行を出す', async () => {
  const occurrenceRun = run({
    id: 'run-2',
    occurrence: { id: 'occ-1', scheduleId: 'sch-1' },
    replies: [reply()],
  })
  const interrupted = run({ status: { _tag: 'interrupted', by: 'user' } })
  await using host = fakeHost({
    'GET /api/runs': { body: [occurrenceRun, run({ id: 'run-1', status: { _tag: 'running' } })] },
    'GET /api/runs/run-2': { body: occurrenceRun },
    'POST /api/runs/run-1/cancel': { body: interrupted },
  })
  expect((await kurumi(['run', 'list'], host)).out).toBe(
    `run-2\tsucceeded\t${iso}\t1 replies\toccurrence occ-1 of schedule sch-1\nrun-1\trunning\t${iso}\t0 replies\n`,
  )
  expect(JSON.parse((await kurumi(['run', 'show', 'run-2'], host)).out)).toEqual(occurrenceRun)
  expect((await kurumi(['run', 'cancel', 'run-1'], host)).out).toBe(
    `run-1\tinterrupted\t${iso}\t0 replies\n`,
  )
})

const addArgs = (...flags: string[]) => ['schedule', 'add', 'n', '--prompt', 'p', ...flags]

const refusal = (status: number, body: unknown) => ({ status, body })

test('schedule add は、flag から規則の要求を作る。遅れの上限は分から ms にし、省いたものは載せない', async () => {
  await using host = fakeHost({ 'POST /api/schedules': { status: 201, body: morning } })
  const add = (...flags: string[]) => kurumi(addArgs(...flags), host)
  await add('--once', '2026-12-24T09:00:00+09:00')
  await add('--cron', '0 9 * * *', '--time-zone', 'Asia/Tokyo', '--max-lateness-minutes', '30')
  await add('--every-days', '3', '--time', '09:00', '--anchor', '2026-01-05')
  await add(
    '--every-weeks',
    '2',
    '--weekdays',
    '3,1',
    '--time',
    '10:30',
    '--anchor',
    '2026-01-05',
    '--time-zone',
    'America/New_York',
  )
  expect(host.requests.map((r) => r.body)).toEqual([
    { name: 'n', prompt: 'p', rule: { kind: 'once', at: '2026-12-24T09:00:00+09:00' } },
    {
      name: 'n',
      prompt: 'p',
      rule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
      maxLatenessMs: 1_800_000,
    },
    {
      name: 'n',
      prompt: 'p',
      rule: { kind: 'every', every: { days: 3 }, at: '09:00', anchor: '2026-01-05' },
    },
    {
      name: 'n',
      prompt: 'p',
      rule: {
        kind: 'every',
        every: { weeks: 2 },
        at: '10:30',
        anchor: '2026-01-05',
        weekdays: [3, 1],
        timeZone: 'America/New_York',
      },
    },
  ])
})

test('schedule add は、登録した Schedule を 1 行に 1 つの項目で出し、予定の時刻は規則の時刻帯で書く', async () => {
  await using host = fakeHost({
    'POST /api/schedules': {
      status: 201,
      body: { ...morning, name: 'morning\nshift', prompt: 'check  the\ninbox' },
    },
  })
  const added = await kurumi(
    ['schedule', 'add', 'morning', '--prompt', 'p', '--cron', '0 9 * * *'],
    host,
  )
  expect(added).toMatchObject({
    code: 0,
    out: [
      'id\tsch-1',
      'name\tmorning shift',
      'agent\tdefault',
      'status\tactive',
      'rule\tcron 0 9 * * * (Asia/Tokyo)',
      'prompt\tcheck the inbox',
      'max lateness\t1h',
      'next\t2026-12-10T09:00:00+09:00',
      'next\t2026-12-11T09:00:00+09:00',
      `created\t${iso}`,
      '',
    ].join('\n'),
  })
})

test('schedule add --agent と schedule list --agent は、Agent の名前を Host に渡す', async () => {
  await using host = fakeHost({
    'POST /api/schedules': { status: 201, body: morning },
    'GET /api/schedules': { body: [] },
  })
  await kurumi(addArgs('--once', '2026-12-24T09:00:00+09:00', '--agent', 'work'), host)
  await kurumi(['schedule', 'list', '--agent', 'work'], host)
  expect(host.requests[0]?.body).toMatchObject({ agent: 'work' })
  expect(host.requests[1]?.route).toBe('GET /api/schedules?agent=work')
})

test('schedule list は、状態と規則と次の予定の時刻を出し、予定が無ければ - を出す', async () => {
  await using host = fakeHost({
    'GET /api/schedules': {
      body: [morning, { ...morning, id: 'sch-2', name: 'later', status: 'paused', next: [] }],
    },
  })
  expect((await kurumi(['schedule', 'list'], host)).out).toBe(
    'sch-1\tdefault\tactive\tmorning\tcron 0 9 * * * (Asia/Tokyo)\t2026-12-10T09:00:00+09:00\nsch-2\tdefault\tpaused\tlater\tcron 0 9 * * * (Asia/Tokyo)\t-\n',
  )
})

test('schedule show は、Schedule に続けて Occurrence を、始めた Run と Session か見送りの理由と一緒に出す', async () => {
  const started: Occurrence = {
    id: 'occ-3',
    scheduleId: 'sch-1',
    scheduledAt: Date.parse('2026-12-03T00:00:00Z'),
    recordedAt: at,
    outcome: {
      _tag: 'started',
      run: { id: 'run-3', sessionId: 's-3', status: { _tag: 'interrupted', by: 'user' } },
    },
  }
  const detail: ScheduleDetail = {
    schedule: morning,
    occurrences: [
      started,
      { ...started, id: 'occ-2', outcome: { _tag: 'started' } },
      { ...started, id: 'occ-1', outcome: { _tag: 'skipped', reason: 'previousRunning' } },
    ],
  }
  await using host = fakeHost({ 'GET /api/schedules/sch-1': { body: detail } })
  const lines = (await kurumi(['schedule', 'show', 'sch-1'], host)).out.split('\n')
  expect(lines.slice(0, 5)).toEqual([
    'id\tsch-1',
    'name\tmorning',
    'agent\tdefault',
    'status\tactive',
    'rule\tcron 0 9 * * * (Asia/Tokyo)',
  ])
  expect(lines.filter((l) => l.startsWith('occurrence\t'))).toEqual([
    'occurrence\t2026-12-03T09:00:00+09:00\tocc-3\tstarted\trun run-3\tsession s-3\tinterrupted by the user',
    'occurrence\t2026-12-03T09:00:00+09:00\tocc-2\tstarted\trun -\tsession -\t-',
    'occurrence\t2026-12-03T09:00:00+09:00\tocc-1\tskipped (previousRunning)',
  ])
})

test('schedule set は、変える項目だけを送り、新しい規則は規則ごと送る', async () => {
  await using host = fakeHost({ 'PATCH /api/schedules/sch-1': { body: morning } })
  await kurumi(
    [
      'schedule',
      'set',
      'sch-1',
      '--name',
      'evening',
      '--prompt',
      'summarize',
      '--max-lateness-minutes',
      '30',
    ],
    host,
  )
  await kurumi(['schedule', 'set', 'sch-1', '--cron', '30 18 * * 1-5'], host)
  expect(host.requests.map((r) => r.body)).toEqual([
    { name: 'evening', prompt: 'summarize', maxLatenessMs: 1_800_000 },
    { rule: { kind: 'cron', expression: '30 18 * * 1-5' } },
  ])
})

test('schedule の pause・resume・rm は、id を道に入れて送り、結果を出す。一時停止した Schedule の予定は - になる', async () => {
  await using host = fakeHost({
    'POST /api/schedules/sch-1/pause': { body: { ...morning, status: 'paused', next: [] } },
    'POST /api/schedules/sch-1/resume': { body: morning },
    'DELETE /api/schedules/sch-1': { status: 204 },
  })
  const paused = await kurumi(['schedule', 'pause', 'sch-1'], host)
  expect(paused.out).toContain('status\tpaused\nrule\t')
  expect(paused.out).toContain('next\t-\n')
  expect((await kurumi(['schedule', 'resume', 'sch-1'], host)).out).toContain('status\tactive\n')
  expect((await kurumi(['schedule', 'rm', 'sch-1'], host)).out).toBe('removed sch-1\n')
})

test('flag の誤りと空の名前は、理由を 1 行で出して 1 で終わり、Host に要求を送らない', async () => {
  await using host = fakeHost({})
  const chooseRule = 'choose the rule with --once, --cron, --every-days or --every-weeks'
  const cases: [string[], string][] = [
    [addArgs(), `kurumi: ${chooseRule}\n`],
    [
      addArgs('--cron', '0 9 * * *', '--once', '2030-01-01T00:00:00Z'),
      `kurumi: give only one rule: ${chooseRule}\n`,
    ],
    [addArgs('--time', '09:00'), `kurumi: ${chooseRule}\n`],
    [
      addArgs('--every-days', '3'),
      'kurumi: --every-days and --every-weeks need --time and --anchor\n',
    ],
    [['schedule', 'set', 'sch-1'], 'kurumi: nothing to change\n'],
  ]
  for (const [args, err] of cases)
    expect(await kurumi(args, host), args.join(' ')).toEqual({ code: 1, out: '', err })
  const unnamed = await kurumi(
    ['schedule', 'add', '', '--prompt', 'p', '--cron', '0 9 * * *'],
    host,
  )
  expect(unnamed.code).toBe(1)
  expect(unnamed.err).toStartWith('kurumi: Expected a value with a length of at least 1')
  expect(host.requests).toEqual([])
})

test('Host が型の付いたエラーで断った操作は、理由を 1 行で出して 1 で終わる', async () => {
  await using host = fakeHost({
    'POST /api/connections': refusal(400, { _tag: 'ConnectionRejected', message: 'wrong secret' }),
    'POST /api/grants': refusal(400, { _tag: 'GrantRejected', message: 'already granted' }),
    'DELETE /api/connections/nope': refusal(404, { _tag: 'ConnectionNotFound', name: 'nope' }),
    'GET /api/actions': refusal(503, { _tag: 'ActionsUnavailable', message: 'docker is missing' }),
    'POST /api/messages': refusal(400, {
      _tag: 'MessageRejected',
      message: 'no Grant for api.anthropic.com:443',
    }),
    'GET /api/messages/nope': refusal(404, { _tag: 'RequestNotFound', id: 'nope' }),
    'POST /api/runs/nope/cancel': refusal(404, { _tag: 'RunNotFound', id: 'nope' }),
    'GET /api/sessions/nope': refusal(404, { _tag: 'SessionNotFound', id: 'nope' }),
    'DELETE /api/sessions/s-1': refusal(409, {
      _tag: 'SessionBusy',
      id: 's-1',
      reason: { _tag: 'running', runId: 'run-7' },
    }),
    'POST /api/schedules': refusal(400, { _tag: 'ScheduleRejected', message: 'in the past' }),
    'GET /api/schedules/nope': refusal(404, { _tag: 'ScheduleNotFound', id: 'nope' }),
    'POST /api/agents': refusal(400, { _tag: 'AgentRejected', message: 'invalid agent name: X' }),
    'PUT /api/agents/default': refusal(404, { _tag: 'AgentNotFound', name: 'nobody' }),
    'DELETE /api/agents/main': refusal(400, {
      _tag: 'AgentRejected',
      message: 'Agent main is the Default Agent; make another Agent the default first',
    }),
  })
  const cases: [string[], string][] = [
    [['connection', 'add', 'anthropic'], 'wrong secret'],
    [['grant', 'add', 'github'], 'already granted'],
    [['connection', 'remove', 'nope'], 'no connection named nope'],
    [['action', 'list'], 'the Action list is unavailable: docker is missing'],
    [['send', 'hello'], 'no Grant for api.anthropic.com:443'],
    [['message', 'show', 'nope'], 'no message nope'],
    [['run', 'cancel', 'nope'], 'no run nope'],
    [['session', 'show', 'nope'], 'no session nope'],
    [['session', 'remove', 's-1'], 'session s-1 is busy: run run-7 is running'],
    [['schedule', 'add', 'n', '--prompt', 'p', '--once', '2020-01-01T00:00:00Z'], 'in the past'],
    [['schedule', 'show', 'nope'], 'no schedule nope'],
    [['agent', 'create', 'X'], 'invalid agent name: X'],
    [['agent', 'default', 'nobody'], 'no agent named nobody'],
    [
      ['agent', 'delete', 'main'],
      'Agent main is the Default Agent; make another Agent the default first',
    ],
  ]
  const results = await Promise.all(cases.map(([args]) => kurumi(args, { ...host, stdin: 'x' })))
  expect(results.map((r) => r.err)).toEqual(cases.map(([, reason]) => `kurumi: ${reason}\n`))
  for (const r of results) expect(r).toMatchObject({ code: 1, out: '' })
})

const accepted = message({ _tag: 'pending', scheduled: true })
const answeredWith = (over: Partial<Reply> = {}) =>
  message({ _tag: 'answered', runId: 'run-1', replyId: 'rp-1' }, { reply: reply(over) })
const detail = (...messages: SessionDetail['messages']): SessionDetail => ({
  session: { id: 's-1', createdAt: at, agent: 'default' },
  messages,
  runs: [],
  staleSandbox: false,
})
const noRemarks = { 'GET /api/sessions/s-1': { body: detail() } }

test('kurumi send は、受け付けた Message の id を標準エラーに出し、返事済みになるまで待って、Reply の文を標準出力に出して 0 で終わる', async () => {
  await using host = fakeHost({
    'POST /api/messages': { status: 202, body: accepted },
    'GET /api/messages/m-1': inOrder(
      { body: accepted },
      { body: message({ _tag: 'delivered', runId: 'run-1' }) },
      { body: answeredWith({ text: 'reply to: hello' }) },
    ),
    ...noRemarks,
  })
  expect(await kurumi(['send', 'hello'], host)).toEqual({
    code: 0,
    out: 'reply to: hello\n',
    err: 'kurumi: message m-1, session s-1\n',
  })
  expect(host.requests[0]).toEqual({ route: 'POST /api/messages', body: { text: 'hello' } })
})

const remark = (id: string, text: string): Remark => ({
  _tag: 'remark',
  id,
  runId: 'run-1',
  createdAt: at,
  text,
})

test('kurumi send は、Reply を待つ間に、Request を処理する Run の Remark を記録の順に 1 度ずつ標準エラーへ出し、Reply の直前の Remark も出し切ってから Reply を出す', async () => {
  const before = remark('rm-0', 'for an earlier request')
  const request = message({ _tag: 'delivered', runId: 'run-1' })
  const [first, second, last, after] = [
    remark('rm-1', 'reading the inbox'),
    remark('rm-2', 'found 3 threads\nsummarizing'),
    remark('rm-3', 'almost done'),
    remark('rm-4', 'for a later request'),
  ]
  await using host = fakeHost({
    'POST /api/messages': { status: 202, body: accepted },
    'GET /api/messages/m-1': inOrder(
      { body: accepted },
      { body: request },
      { body: request },
      { body: answeredWith({ text: 'reply to: hello' }) },
    ),
    'GET /api/sessions/s-1': inOrder(
      { body: detail(before, request, first) },
      { body: detail(before, request, first, second) },
      { body: detail(before, request, first, second, last, reply(), after) },
    ),
  })
  expect(await kurumi(['send', 'hello'], host)).toEqual({
    code: 0,
    out: 'reply to: hello\n',
    err: 'kurumi: message m-1, session s-1\nreading the inbox\nfound 3 threads\nsummarizing\nalmost done\n',
  })
})

test('kurumi send は、失敗の Reply なら文を標準出力に、失敗の種類を標準エラーに出して 1 で終わる', async () => {
  await using host = fakeHost({
    'POST /api/messages': { status: 202, body: accepted },
    'GET /api/messages/m-1': {
      body: answeredWith({ ok: false, error: 'error_max_turns', text: 'turn limit' }),
    },
    ...noRemarks,
  })
  const r = await kurumi(['send', 'hello'], host)
  expect(r.code).toBe(1)
  expect(r.out).toBe('turn limit\n')
  expect(r.err).toEndWith('kurumi: the reply failed: error_max_turns\n')
})

const unansweredEnds = [
  ['失敗した', { _tag: 'failed', reason: 'boom\nat somewhere' }, 'run run-1 failed: boom'],
  ['利用者が止めた', { _tag: 'interrupted', by: 'user' }, 'run run-1 was interrupted by the user'],
  ['返事なしで終わった', { _tag: 'succeeded' }, 'run run-1 ended without a reply'],
] as const

for (const [title, status, end] of unansweredEnds) {
  test(`kurumi send は、返事なしになったとき、${title} Run の終わり方を添えて 1 で終わる`, async () => {
    await using host = fakeHost({
      'POST /api/messages': { status: 202, body: accepted },
      'GET /api/messages/m-1': { body: message({ _tag: 'unanswered', runId: 'run-1' }) },
      'GET /api/runs/run-1': { body: run({ status }) },
      ...noRemarks,
    })
    const r = await kurumi(['send', 'hello'], host)
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toEndWith(
      `kurumi: no reply, and the message is not sent again because the agent may have read it (${end})\n`,
    )
  })
}

const waits =
  'kurumi: no run is scheduled; the message waits, and the next message sent to session s-1 starts a run that handles it'

test('kurumi send は、待ちに戻って Run の予定が無いとき、次に送ったときの Run が処理することを出して 1 で終わり、渡された Run があればその終わり方を添える', async () => {
  const stopped = run({ status: { _tag: 'interrupted', by: 'user' } })
  const idle = message({ _tag: 'pending', scheduled: false })
  await using handedAtSend = fakeHost({
    'POST /api/messages': { status: 202, body: message({ _tag: 'delivered', runId: 'run-1' }) },
    'GET /api/messages/m-1': { body: idle },
    'GET /api/runs/run-1': { body: stopped },
    ...noRemarks,
  })
  await using handedLater = fakeHost({
    'POST /api/messages': { status: 202, body: accepted },
    'GET /api/messages/m-1': inOrder(
      { body: message({ _tag: 'delivered', runId: 'run-1' }) },
      { body: idle },
    ),
    'GET /api/runs/run-1': { body: stopped },
    ...noRemarks,
  })
  await using neverHanded = fakeHost({
    'POST /api/messages': { status: 202, body: accepted },
    'GET /api/messages/m-1': { body: idle },
  })
  const end = ' (run run-1 was interrupted by the user)\n'
  for (const [host, tail] of [
    [handedAtSend, end],
    [handedLater, end],
    [neverHanded, '\n'],
  ] as const) {
    const r = await kurumi(['send', 'hello'], host)
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toEndWith(`${waits}${tail}`)
  }
})

test('kurumi send --detach は、Host が受け付けたら待たずに 0 で終わる。-s で Session を指す', async () => {
  await using host = fakeHost({ 'POST /api/messages': { status: 202, body: accepted } })
  expect(await kurumi(['send', '--detach', '-s', 's-1', 'again'], host)).toEqual({
    code: 0,
    out: '',
    err: 'kurumi: message m-1, session s-1\n',
  })
  expect(host.requests).toEqual([
    { route: 'POST /api/messages', body: { text: 'again', sessionId: 's-1' } },
  ])
})

test('Host のトークンが無ければ、Host を起こすよう出して 1 で終わる。--help は Host 無しでも出る', async () => {
  const none = { url: 'http://127.0.0.1:9', home: '/nonexistent-kurumi-home' }
  const status = await kurumi(['status'], none)
  expect(status.code).toBe(1)
  expect(status.err).toContain('start the Host with bun run host')
  const help = await kurumi(['--help'], none)
  expect(help.code).toBe(0)
  expect(help.out).toContain('Operate and observe the Kurumi Host')
})

test('Host に繋がらなければ、そう出して 1 で終わる', async () => {
  await using host = fakeHost({})
  const r = await kurumi(['status'], { url: 'http://127.0.0.1:9', home: host.home })
  expect(r.code).toBe(1)
  expect(r.err).toContain('kurumi: cannot reach the Host')
})

test('Zsh の補完を CLI の定義から作る。Template は CLI が知る名前を候補に出し、知らない名前は断る', async () => {
  await using host = fakeHost({})
  const r = await kurumi(['--completions', 'zsh'], host)
  expect(r.code).toBe(0)
  expect(r.out).toStartWith('#compdef kurumi')
  for (const line of [
    "'connection:Manage Connections'",
    "'remove:Remove a Connection and its Grants'",
    `:Template to make the Connection from:(${Object.keys(templates).join(' ')})`,
  ])
    expect(r.out).toContain(line)
  expect((await kurumi(['connection', 'add', 'nope'], host)).code).not.toBe(0)
  expect(host.requests).toEqual([])
})

test('本物の Host と話せる。Connection を足し、Message を送ると受け付けられて 0 で終わり、Host の状態を読める', async () => {
  const docker = fakeDocker()
  const host = await docker.start()
  try {
    expect(
      (await kurumi(['connection', 'add', 'anthropic'], { ...host, stdin: 'sk-ant-oat-x' })).code,
    ).toBe(0)
    expect((await kurumi(['grant', 'add', 'anthropic'], host)).code).toBe(0)
    expect((await kurumi(['send', '--detach', 'hello'], host)).code).toBe(0)
    expect((await kurumi(['status'], host)).out).toContain(`home\t${host.home}\n`)

    expect((await kurumi(['agent', 'create', 'work'], host)).out).toBe('created work\n')
    expect((await kurumi(['agent', 'create', 'work'], host)).code).toBe(1)
    expect((await kurumi(['grant', 'add', 'anthropic', '--agent', 'work'], host)).code).toBe(0)
    expect((await kurumi(['send', '--detach', '--agent', 'work', 'hi'], host)).code).toBe(0)
    expect((await kurumi(['session', 'list', '--agent', 'work'], host)).out).toMatch(/\twork\t/)
    expect((await kurumi(['session', 'list'], host)).out.trim().split('\n')).toHaveLength(2)
    expect((await kurumi(['agent', 'default', 'work'], host)).code).toBe(0)
    expect((await kurumi(['agent', 'list'], host)).out).toMatch(/^default\t-\t.*\nwork\tdefault\t/)
    expect((await kurumi(['grant', 'list', '--agent', 'nobody'], host)).err).toBe(
      'kurumi: no agent named nobody\n',
    )
  } finally {
    await host.stop()
    docker.remove()
  }
})

const ptyKurumi = (
  args: string[],
  { url, home }: { readonly url: string; readonly home: string },
) => {
  let output = ''
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
    env: { ...process.env, KURUMI_HOST_URL: url, KURUMI_HOME: home },
    terminal: {
      cols: 100,
      rows: 30,
      data: (_, bytes) => (output += new TextDecoder().decode(bytes)),
    },
  })
  return {
    output: () => output,
    write: (text: string) => proc.terminal!.write(text),
    resize: (cols: number, rows: number) => proc.terminal!.resize(cols, rows),
    exited: proc.exited,
    cooked: () => (proc.terminal!.localFlags & (process.platform === 'darwin' ? 0x100 : 0x2)) !== 0,
    kill: () => proc.kill(),
  }
}

const eventually = async <A>(read: () => A, done: (a: A) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const a = read()
    if (done(a)) return a
    await Bun.sleep(50)
  }
  throw new Error(`timed out: ${JSON.stringify(read())}`)
}

type ShellScript = (ws: Bun.ServerWebSocket<unknown>) => void

const fakeShellHost = (first: ShellScript) => {
  const token = 'fake-host-token'
  const home = mkdtempSync(join(tmpdir(), 'kurumi-cli-home-'))
  writeFileSync(join(home, 'host-token'), `${token}\n`)
  const seen = { queries: [] as string[], texts: [] as string[], bytes: [] as string[] }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, s) => {
      const url = new URL(request.url)
      if (
        request.headers.get('authorization') !== `Bearer ${token}` ||
        url.pathname !== '/api/shell'
      )
        return new Response(null, { status: 403 })
      seen.queries.push(url.search)
      return s.upgrade(request, { data: undefined })
        ? undefined
        : new Response(null, { status: 400 })
    },
    websocket: {
      open: first,
      message: (ws, frame) => {
        if (typeof frame === 'string') {
          seen.texts.push(frame)
          return
        }
        const text = new TextDecoder().decode(frame)
        seen.bytes.push(text)
        const exit = /exit (\d+)/.exec(text)
        if (exit) {
          ws.send(JSON.stringify({ _tag: 'exited', code: Number(exit[1]) }))
          ws.close()
        } else ws.send(new TextEncoder().encode(text.toUpperCase()))
      },
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    home,
    seen,
    [Symbol.asyncDispose]: async () => {
      await server.stop(true)
      rmSync(home, { recursive: true, force: true })
    },
  }
}

const opened: ShellScript = (ws) => ws.send(JSON.stringify({ _tag: 'opened' }))

test('kurumi shell は、端末を raw にして入力のバイトと画面の大きさの変更を Host に送り、返ったバイトを書き、シェルの終了コードで終わる', async () => {
  await using host = fakeShellHost(opened)
  const cli = ptyKurumi(['shell'], host)
  await eventually(
    () => host.seen.queries,
    (q) => q.length === 1,
  )
  expect(host.seen.queries[0]).toBe('?columns=100&rows=30')
  await eventually(cli.cooked, (cooked) => !cooked)
  cli.write('hello\r')
  await eventually(cli.output, (o) => o.includes('HELLO'))
  cli.write('\x03')
  await eventually(
    () => host.seen.bytes,
    (b) => b.includes('\x03'),
  )
  cli.resize(120, 40)
  await eventually(
    () => host.seen.texts,
    (t) => t.length === 1,
  )
  expect(JSON.parse(host.seen.texts[0]!)).toEqual({ _tag: 'resize', columns: 120, rows: 40 })
  cli.write('exit 5\r')
  expect(await cli.exited).toBe(5)
  expect(cli.cooked()).toBe(true)
})

test('kurumi shell --session は、その Session の id を Host に渡す', async () => {
  await using host = fakeShellHost(opened)
  const cli = ptyKurumi(['shell', '--session', 's-1'], host)
  await eventually(
    () => host.seen.queries,
    (q) => q.length === 1,
  )
  expect(host.seen.queries[0]).toBe('?sessionId=s-1&columns=100&rows=30')
  await eventually(cli.cooked, (cooked) => !cooked)
  cli.write('exit 0\r')
  expect(await cli.exited).toBe(0)
})

test('kurumi shell --agent は、Agent の名前を Host に渡し、Host が断った Agent は読める文で伝える', async () => {
  await using host = fakeShellHost(opened)
  const cli = ptyKurumi(['shell', '--agent', 'work'], host)
  await eventually(
    () => host.seen.queries,
    (q) => q.length === 1,
  )
  expect(host.seen.queries[0]).toBe('?agent=work&columns=100&rows=30')
  await eventually(cli.cooked, (cooked) => !cooked)
  cli.write('exit 0\r')
  expect(await cli.exited).toBe(0)

  await using missing = fakeShellHost((ws) => {
    ws.send(JSON.stringify({ _tag: 'AgentNotFound', name: 'nobody' }))
    ws.close()
  })
  const refused = ptyKurumi(['shell', '--agent', 'nobody'], missing)
  expect(await refused.exited).toBe(1)
  expect(refused.output()).toContain('no agent named nobody')
})

test('Host が理由 shell の SessionBusy で断ると、読める文を出して 1 で終わり、端末を戻す', async () => {
  await using host = fakeShellHost((ws) => {
    ws.send(JSON.stringify({ _tag: 'SessionBusy', id: 's-1', reason: { _tag: 'shell' } }))
    ws.close()
  })
  const cli = ptyKurumi(['shell', '--session', 's-1'], host)
  expect(await cli.exited).toBe(1)
  expect(cli.output()).toContain('session s-1 is busy: a shell is open in it')
  expect(cli.cooked()).toBe(true)
})

test('存在しない Session と準備の失敗は、理由を出して 1 で終わる', async () => {
  await using missing = fakeShellHost((ws) => {
    ws.send(JSON.stringify({ _tag: 'SessionNotFound', id: 's-9' }))
    ws.close()
  })
  const a = ptyKurumi(['shell', '--session', 's-9'], missing)
  expect(await a.exited).toBe(1)
  expect(a.output()).toContain('no session s-9')
  await using rejected = fakeShellHost((ws) => {
    ws.send(JSON.stringify({ _tag: 'ShellRejected', message: 'the image is missing' }))
    ws.close()
  })
  const b = ptyKurumi(['shell'], rejected)
  expect(await b.exited).toBe(1)
  expect(b.output()).toContain('the image is missing')
})

test('Host が終了を知らせずに閉じたときは、そう出して 1 で終わる', async () => {
  await using host = fakeShellHost((ws) => {
    ws.send(JSON.stringify({ _tag: 'opened' }))
    ws.close()
  })
  const cli = ptyKurumi(['shell'], host)
  expect(await cli.exited).toBe(1)
  expect(cli.output()).toContain('the Host closed the shell')
})

test('標準入力が端末でないと、断って 1 で終わり、Host に繋がない', async () => {
  await using host = fakeShellHost(opened)
  const r = await kurumi(['shell'], host)
  expect(r.code).toBe(1)
  expect(r.err).toContain('kurumi shell needs a terminal')
  expect(host.seen.queries).toEqual([])
})

test('本物の Host の Shell に入り、シェルの終了コードで終わる。Session を指定すると、Run が動いている間は断られる', async () => {
  const docker = fakeDocker()
  const host = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...host, stdin: 'sk-ant-oat-x' })
    await kurumi(['grant', 'add', 'anthropic'], host)
    const cli = ptyKurumi(['shell'], host)
    cli.write('echo from-$((40+2))\r')
    await eventually(cli.output, (o) => o.includes('from-42'))
    cli.write('exit 3\r')
    expect(await cli.exited).toBe(3)

    const sent = await kurumi(['send', '--detach', 'hello'], host)
    const sessionId = /session (\S+)/.exec(sent.err)![1]!
    const busy = ptyKurumi(['shell', '--session', sessionId], host)
    expect(await busy.exited).toBe(1)
    expect(busy.output()).toContain(`session ${sessionId} is busy: run`)
  } finally {
    await host.stop()
    docker.remove()
  }
}, 60_000)
