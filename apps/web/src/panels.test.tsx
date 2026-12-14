import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  Agent as AgentRecord,
  Connection,
  Grant,
  Message,
  Occurrence,
  Remark,
  Reply,
  Request as HostRequest,
  Run,
  Schedule,
  ScheduleDetail,
  Session,
  Template,
} from '@kurumi/host-api'

declare global {
  // oxlint-disable-next-line no-underscore-dangle -- ui-sdk が読む名前
  var __UI_SDK_STRICT__: boolean | undefined
}

GlobalRegistrator.register({ url: 'http://kurumi.test/' })
// oxlint-disable-next-line no-underscore-dangle -- ui-sdk が読む名前
globalThis.__UI_SDK_STRICT__ = true
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []

const { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } =
  await import('@testing-library/react')
const { App, usePoll } = await import('./App.tsx')
const { createAgent } = await import('@ui-sdk/react/agent')
const {
  ActionsPanel,
  AgentSettings,
  CreateAgent,
  ConnectionsPanel,
  GrantsPanel,
  HostPanel,
  Navigate,
  RunsPanel,
  SchedulesPanel,
  SessionsPanel,
} = await import('./panels.tsx')

// Host に繋がらない状態を既定にして、Host に要求を出す試験が本物のネットワークへ出ないようにする
const fetching = spyOn(globalThis, 'fetch').mockImplementation(
  Object.assign(() => Promise.reject(new TypeError('network')), { preconnect: () => {} }),
)

afterEach(cleanup)
afterAll(async () => {
  cleanup()
  fetching.mockRestore()
  await new Promise((done) => setImmediate(done))
  await GlobalRegistrator.unregister()
})

const connections: Connection[] = [
  {
    name: 'anthropic',
    destinations: [
      {
        host: 'api.anthropic.com',
        port: 443,
        attach: { kind: 'header', header: 'x-api-key', prefix: '' },
      },
    ],
  },
  {
    name: 'github',
    plugin: { name: 'github' },
    destinations: [
      {
        host: 'api.github.com',
        port: 443,
        attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
      },
    ],
  },
]
const templates: Template[] = connections.map(({ plugin, ...c }) => ({
  ...c,
  secretPrefix: '',
  ...(plugin ? { plugin: plugin.name } : {}),
}))
const grants: Grant[] = [
  { connection: 'anthropic', destinations: connections[0]!.destinations },
  {
    connection: 'github',
    destinations: connections[1]!.destinations,
    plugin: { name: 'github', enabled: false },
  },
]
const now = Date.now()
const runs: Run[] = [
  {
    id: 'run-1',
    sessionId: 's-new',
    startedAt: now - 5000,
    status: { _tag: 'running' },
    replies: [],
    remarks: [],
    results: [],
    events: [],
    toolCalls: [],
  },
  {
    id: 'run-2',
    sessionId: 's-old',
    startedAt: now - 90_000,
    finishedAt: now - 30_000,
    status: { _tag: 'succeeded' },
    replies: [
      {
        _tag: 'reply',
        id: '1',
        runId: 'run-2',
        createdAt: now - 30_000,
        ok: true,
        text: 'opened pull request 7',
        requestIds: ['m-1'],
      },
    ],
    remarks: [],
    results: [],
    events: [
      {
        kind: 'sent',
        connection: 'github',
        host: 'api.github.com',
        port: 443,
        method: 'POST',
        path: '/pulls',
        status: 201,
      },
    ],
    toolCalls: [],
  },
  {
    id: 'run-3',
    sessionId: 's-b',
    startedAt: now - 3_600_000,
    finishedAt: now - 3_500_000,
    status: { _tag: 'failed', reason: 'boom' },
    replies: [],
    remarks: [],
    results: [],
    events: [{ kind: 'refused', status: 403, host: 'evil.test', port: 443 }],
    toolCalls: [],
  },
]
const sessions: Session[] = [
  { id: 's-new', createdAt: now - 100_000, agent: 'work', runningRunId: 'run-1' },
  { id: 's-b', createdAt: now - 4_000_000, agent: 'default' },
]
const agents: AgentRecord[] = [
  { name: 'default', createdAt: now - 9_000_000, default: true },
  { name: 'work', createdAt: now - 8_000_000, default: false },
]

const requestOf = ([input, init]: readonly [RequestInfo | URL, RequestInit?]) =>
  input instanceof Request ? input : new Request(input, init)
const refresh = () => Promise.resolve()

type Agent = ReturnType<typeof createAgent>
const named = (agent: Agent) => {
  const entries = agent
    .snapshot()
    .filter((entry) => !entry.offPage && entry.component !== 'more' && entry.component !== 'closed')
  for (const entry of entries)
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy()
  return entries.map((entry) => entry.label)
}

const facts = (scope = within(document.body)) => {
  const definitions = scope.getAllByRole('definition')
  return Object.fromEntries(
    scope.getAllByRole('term').map((term, i) => [term.textContent, definitions[i]!.textContent]),
  )
}
const cellsOf = (row: HTMLElement) =>
  within(row)
    .queryAllByRole('cell')
    .map((cell) => cell.textContent)

test('an agent finds every Connections control by name and can fill the form', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(<ConnectionsPanel connections={connections} templates={templates} refresh={refresh} />)

  const labels = named(agent)
  for (const label of [
    'Template',
    'Connection name (optional)',
    'Secret',
    'Add connection',
    'Remove anthropic',
    'Remove github',
  ]) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  }

  const result = await agent.act({
    steps: [
      { ref: 'Connection name (optional)', action: 'setValue', args: ['work'] },
      { ref: 'Secret', action: 'setValue', args: ['github_pat_fake'] },
    ],
  })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByLabelText<HTMLInputElement>('Connection name (optional)').value).toBe('work')

  const remove = await agent.act({
    steps: [{ ref: 'Remove github', action: 'press', args: ['Yes, delete github'] }],
  })
  expect(remove.ok).toBe(false)
})

test('replacing a credential sends the new secret for the chosen connection', async () => {
  fetching.mockClear()
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(<ConnectionsPanel connections={connections} templates={templates} refresh={refresh} />)
  const filled = await agent.act({
    steps: [{ ref: 'New credential value', action: 'setValue', args: ['sk-ant-oat-new'] }],
  })
  expect(filled.ok, filled.error?.message).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Replace credential' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const [input, init] = fetching.mock.calls[0]!
  const request = input instanceof Request ? input : new Request(input, init)
  expect(request.method).toBe('PUT')
  expect(new URL(request.url).pathname).toBe('/api/connections/anthropic/credential')
  expect(await request.json()).toEqual({ secret: 'sk-ant-oat-new' })
})

test('a Connection has no switch: it is used only through a Grant, and the table says so', () => {
  render(<ConnectionsPanel connections={connections} templates={templates} refresh={refresh} />)
  expect(screen.queryAllByRole('switch')).toEqual([])
  expect(screen.getByText(/grants nothing/)).toBeTruthy()
})

test('an agent finds every Grants control by name', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(
    <GrantsPanel agent="default" grants={grants} connections={connections} refresh={refresh} />,
  )
  const labels = named(agent)
  for (const label of [
    'Connection',
    'Grant connection',
    'Enable plugin github of github',
    'Revoke anthropic',
    'Revoke github',
  ])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
})

test('the Grants panel tells that a disabled Plugin still lets the agent use the credential', () => {
  render(
    <GrantsPanel agent="default" grants={grants} connections={connections} refresh={refresh} />,
  )
  expect(screen.getByText(/can still use the credential/)).toBeTruthy()
})

test('a Grant with a Plugin has a switch for the Plugin that shows whether it is on, and a Grant without one has none', async () => {
  fetching.mockClear()
  render(
    <GrantsPanel agent="default" grants={grants} connections={connections} refresh={refresh} />,
  )
  const plugin = screen.getByRole('switch', { name: 'Enable plugin github of github' })
  expect(plugin.getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByRole('switch', { name: /Enable plugin .* of anthropic/ })).toBeNull()
  fireEvent.click(plugin)
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const [input, init] = fetching.mock.calls[0]!
  const request = input instanceof Request ? input : new Request(input, init)
  expect(request.method).toBe('PUT')
  expect(new URL(request.url).pathname).toBe('/api/grants/github/plugin/enabled')
  expect(await request.json()).toEqual({ enabled: true, agent: 'default' })
})

test('the Grants panel offers only the connections not yet granted, and granting sends the chosen one', async () => {
  fetching.mockClear()
  render(
    <GrantsPanel
      agent="default"
      grants={[grants[0]!]}
      connections={connections}
      refresh={refresh}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Grant connection' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const [input, init] = fetching.mock.calls[0]!
  const request = input instanceof Request ? input : new Request(input, init)
  expect(request.method).toBe('POST')
  expect(new URL(request.url).pathname).toBe('/api/grants')
  expect(await request.json()).toEqual({ connection: 'github', agent: 'default' })
})

test('Settings で選択中の Agent を既定にする', async () => {
  fetching.mockClear()
  const { rerender } = render(<AgentSettings agent={agents[0]!} refresh={refresh} />)
  expect(screen.queryByRole('button', { name: /Make .* the default Agent/ })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Delete default' })).toBeNull()
  rerender(<AgentSettings agent={agents[1]!} refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Make work the default Agent' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const request = requestOf(fetching.mock.calls[0]!)
  expect([request.method, new URL(request.url).pathname]).toEqual(['PUT', '/api/agents/default'])
  expect(await request.json()).toEqual({ name: 'work' })
})

test('the Agents panel deletes a non-default Agent only after a confirmation, and offers no delete for the Default Agent', async () => {
  fetching.mockClear()
  render(<AgentSettings agent={agents[1]!} refresh={refresh} />)
  const blocked = createAgent({ allow: (step) => !step.confirm })
  const refused = await blocked.act({
    steps: [{ ref: 'Delete work', action: 'press', args: ['Yes, delete work'] }],
  })
  expect(refused.ok).toBe(false)
  expect(fetching).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Delete work' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes, delete work' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const request = requestOf(fetching.mock.calls[0]!)
  expect([request.method, new URL(request.url).pathname]).toEqual(['DELETE', '/api/agents/work'])
})

test('the Agents panel creates an Agent from a name, and shows why the Host refused', async () => {
  fetching.mockClear()
  const agent = createAgent()
  render(<CreateAgent created={() => {}} />)
  expect(named(agent)).toEqual(expect.arrayContaining(['Agent name', 'Create agent']))
  const written = await agent.act({
    steps: [{ ref: 'Agent name', action: 'setValue', args: ['personal'] }],
  })
  expect(written.ok, written.error?.message).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Create agent' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const request = requestOf(fetching.mock.calls[0]!)
  expect([request.method, new URL(request.url).pathname]).toEqual(['POST', '/api/agents'])
  expect(await request.json()).toEqual({ name: 'personal' })
  await screen.findByRole('alert')
})

test('新しい Session は表示中の Agent に送り、既存の Session には Agent 欄を出さない', async () => {
  fetching.mockClear()
  const { unmount } = render(
    <RunsPanel agent="work" runs={[]} sessions={sessions} refresh={refresh} />,
  )
  const send = async () => {
    const written = await createAgent().act({
      steps: [{ ref: 'Message', action: 'setValue', args: ['hello'] }],
    })
    expect(written.ok, written.error?.message).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
    const body = await requestOf(fetching.mock.calls[0]!).json()
    fetching.mockClear()
    return body
  }
  expect(screen.queryByRole('combobox', { name: 'Agent' })).toBeNull()
  expect(await send()).toEqual({ text: 'hello', sessionId: null, agent: 'work' })
  unmount()
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{ session: sessions[0]!, messages: [], runs: [], staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  expect(
    within(screen.getByRole('button', { name: 'Send message' }).closest('form')!).queryByRole(
      'combobox',
    ),
  ).toBeNull()
})

test('全体の一覧で各 Session の Agent を区別できる', () => {
  render(<SessionsPanel sessions={sessions} select={() => {}} refresh={refresh} />)
  const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1)
  expect(rows.map((r) => cellsOf(r).slice(0, 2))).toEqual([
    ['s-new', 'work'],
    ['s-b', 'default'],
  ])
})

test('a Session detail shows its Agent', () => {
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{ session: sessions[0]!, messages: [], runs: [], staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  expect(facts()['Agent']).toBe('work')
})

test('the Grants panel works on the chosen Agent: it sends that Agent with every change', async () => {
  fetching.mockClear()
  render(
    <GrantsPanel grants={[grants[0]!]} connections={connections} agent="work" refresh={refresh} />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Grant connection' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  expect(await requestOf(fetching.mock.calls[0]!).json()).toEqual({
    connection: 'github',
    agent: 'work',
  })
  fetching.mockClear()
  const openRevoke = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Revoke anthropic' }))
    return screen.findByRole('alertdialog', { name: 'Revoke access to anthropic for work?' })
  }
  const dialog = await openRevoke()
  const confirm = (opened: HTMLElement) =>
    within(opened).getByRole('button', { name: 'Revoke access' })
  expect(dialog.textContent).toContain('All runs and shells for work')
  expect(confirm(dialog).getAttribute('data-agent-confirm')).toContain(
    'Revokes access to anthropic for work',
  )
  expect(fetching).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(fetching).not.toHaveBeenCalled()

  fireEvent.click(confirm(await openRevoke()))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const remove = requestOf(fetching.mock.calls[0]!)
  expect([remove.method, new URL(remove.url).pathname, new URL(remove.url).search]).toEqual([
    'DELETE',
    '/api/grants/anthropic',
    '?agent=work',
  ])
})

test('an agent finds every Runs control by name and can write a message', async () => {
  const agent = createAgent()
  render(<RunsPanel agent="work" runs={runs} sessions={sessions} refresh={refresh} />)

  const labels = named(agent)
  for (const label of ['Message', 'Session', 'Send message']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  }
  expect(labels).not.toContain('anthropic')
  expect(labels.filter((l) => l?.includes('run-2'))).toHaveLength(1)

  const result = await agent.act({
    steps: [{ ref: 'Message', action: 'setValue', args: ['hello'] }],
  })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe('hello')
})

test('Send message is disabled while a message is being sent, and comes back when the Host answers', async () => {
  fetching.mockClear()
  const answer = Promise.withResolvers<Response>()
  fetching.mockImplementationOnce(Object.assign(() => answer.promise, { preconnect: () => {} }))
  render(<RunsPanel agent="work" runs={runs} sessions={sessions} refresh={refresh} />)
  const written = await createAgent().act({
    steps: [{ ref: 'Message', action: 'setValue', args: ['hello'] }],
  })
  expect(written.ok, written.error?.message).toBe(true)
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' })
  expect(button.disabled).toBe(false)
  fireEvent.click(button)
  expect(button.disabled).toBe(true)
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  expect(button.disabled).toBe(true)
  answer.reject(new TypeError('network'))
  expect((await screen.findByRole('alert')).textContent).toContain('Host')
  expect(button.disabled).toBe(false)
})

test('the Host panel says when the Host cannot be reached', () => {
  render(<HostPanel error="cannot reach the Host" />)
  expect(screen.getByRole('alert').textContent).toContain('cannot reach the Host')
})

test('the Host panel shows the leftover agent sandboxes, and says when Docker cannot be asked', () => {
  const status = { startedAt: now, home: '/h', pid: 1, runningRuns: 0, leftoverSandboxes: 2 }
  const { unmount } = render(<HostPanel status={status} />)
  expect(facts()['Leftover agent sandboxes']).toBe('2')
  unmount()
  render(<HostPanel status={{ ...status, leftoverSandboxes: 'unknown' }} />)
  expect(facts()['Leftover agent sandboxes']).toBe('Unknown (Docker unreachable)')
})

test('the Actions panel lists each Action, and shows why the list is unavailable', () => {
  const { unmount } = render(
    <ActionsPanel
      actions={[
        { plugin: 'github', action: 'issue.get', access: 'read', description: 'Get an issue' },
        {
          plugin: 'github',
          action: 'issue.comment',
          access: 'write',
          description: 'Add a comment',
        },
      ]}
    />,
  )
  const rows = screen.getAllByRole('row').map(cellsOf)
  expect(rows).toContainEqual(['github', 'issue.get', 'read', 'Get an issue'])
  expect(rows).toContainEqual(['github', 'issue.comment', 'write', 'Add a comment'])
  unmount()

  render(<ActionsPanel error="docker: command not found" />)
  expect(screen.getByRole('alert').textContent).toContain('docker: command not found')
  expect(screen.queryByRole('table')).toBeNull()
})

test('a Run says the gateway events are HTTP observations', () => {
  render(<RunsPanel agent="work" runs={runs} sessions={[]} refresh={refresh} />)
  expect(screen.getAllByText(/do not show which Action ran/).length).toBeGreaterThan(0)
})

const row = (host: string) =>
  screen
    .getAllByRole('row')
    .map(cellsOf)
    .find((cells) => cells.includes(host))

test('Credential Gateway の出来事に、公開の宛先への tunnel と、断った理由を出す', () => {
  const run: Run = {
    ...runs[0]!,
    id: 'run-events',
    events: [
      { kind: 'tunneled', host: 'example.com', port: 443 },
      { kind: 'refused', status: 403, host: 'denied.test', port: 443, reason: 'denied-host' },
      { kind: 'refused', status: 403, host: '127.0.0.1', port: 80, reason: 'internal-address' },
    ],
  }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  expect(row('example.com:443')).toContain('tunneled')
  expect(row('denied.test:443')).toContain('403 denied-host')
  expect(row('127.0.0.1:80')).toContain('403 internal-address')
})

test('Tool Call は実行中も閉じて出し、改行を詰めた入力の見出しから開ける', () => {
  const command = "codemode exec '\nawait github.issue.get({ number: 1 })\n'"
  const run: Run = {
    ...runs[0]!,
    id: 'run-tools',
    toolCalls: [
      {
        id: 't1',
        name: 'Bash',
        input: { command },
        startedAt: now,
        result: { isError: false, output: 'issue body', finishedAt: now },
      },
      { id: 't2', name: 'Read', input: { file_path: '/tmp/a.ts' }, startedAt: now },
    ],
  }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  expect(screen.queryByText('/tmp/a.ts', { selector: 'pre' })).toBeNull()
  expect(screen.getAllByText('running').map((e) => e.getAttribute('data-state'))).toContain(
    'running',
  )
  expect(screen.queryByText('issue body')).toBeNull()
  fireEvent.click(screen.getByText("codemode exec ' await github.issue.get({ number: 1 }) '"))
  expect(screen.getByText(command, { selector: 'pre', normalizer: (x) => x })).toBeTruthy()
  expect(screen.getByText('issue body')).toBeTruthy()
  expect(screen.getByText('succeeded')).toBeTruthy()
})

test('Session の一覧から詳細を開き、その Session の Run を見せる', () => {
  const opened: (string | undefined)[] = []
  const agent = createAgent()
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{
        session: sessions[0]!,
        messages: [],
        runs: runs.slice(0, 2),
        staleSandbox: true,
      }}
      select={(id) => opened.push(id)}
      refresh={refresh}
    />,
  )
  expect(named(agent)).toContain('Show s-b')
  fireEvent.click(screen.getByRole('button', { name: 'Show s-b' }))
  expect(opened).toEqual(['s-b'])
  expect(screen.getAllByText('run-1').length).toBeGreaterThan(0)
  expect(screen.getAllByText('run-2').length).toBeGreaterThan(0)
  expect(screen.queryByRole('button', { name: /Reset/ })).toBeNull()
  expect(facts()['Old agent sandbox']).toBe('Not confirmed gone')
})

test('Message を送る欄は、新しい Session を既定にし、既存の Session を選べる', () => {
  render(<RunsPanel agent="work" runs={[]} sessions={sessions} refresh={refresh} />)
  expect(screen.getByRole('combobox', { name: 'Session' }).textContent).toContain('New session')
  fireEvent.click(screen.getByRole('combobox', { name: 'Session' }))
  expect(screen.getByRole('option', { name: 's-new (run run-1 running)' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 's-b' })).toBeTruthy()
})

test('動いている Run の詳細にだけ、止める操作を名前付きで置く', () => {
  const agent = createAgent()
  render(<RunsPanel agent="work" runs={runs} sessions={sessions} refresh={refresh} />)
  const labels = named(agent)
  expect(labels).toContain('Stop run-1')
  expect(labels.filter((l) => l?.startsWith('Stop '))).toEqual(['Stop run-1'])
})

test('止まった Run は、失敗ではなく中断として、誰が止めたかを見せる', () => {
  const run: Run = { ...runs[2]!, id: 'run-host', status: { _tag: 'interrupted', by: 'host' } }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  expect(screen.getByText('interrupted')).toBeTruthy()
  fireEvent.click(screen.getByText('run-host'))
  expect(screen.getAllByText(/Interrupted because the Host stopped/).length).toBeGreaterThan(0)
  expect(screen.queryByText('Failure reason')).toBeNull()
})

test('Session の詳細に削除の操作を置き、Agent は確かめずに消せない', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{
        session: sessions[1]!,
        messages: [],
        runs: [],
        staleSandbox: false,
      }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  expect(named(agent)).toContain('Remove session s-b')
  const remove = await agent.act({
    steps: [{ ref: 'Remove session s-b', action: 'press', args: ['Yes, delete session s-b'] }],
  })
  expect(remove.ok).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Remove session s-b' }))
  expect(screen.getByText(/The agent home and the workspace stay/)).toBeTruthy()
})

test('Run は、その Run の Reply を成功か失敗かと一緒に出す', () => {
  const failed: Reply = {
    _tag: 'reply',
    id: '2',
    runId: 'run-2',
    createdAt: now,
    ok: false,
    error: 'error_max_turns',
    text: 'turn limit',
    requestIds: ['m-1', 'm-2'],
  }
  const run: Run = { ...runs[1]!, replies: [...runs[1]!.replies, failed] }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  expect(within(screen.getByRole('button', { name: /run-2/ })).getByText('turn limit')).toBeTruthy()
  fireEvent.click(screen.getByText('run-2'))
  expect(screen.getByText('opened pull request 7', { selector: 'pre' })).toBeTruthy()
  expect(screen.getByText('Reply failed: error_max_turns')).toBeTruthy()
  expect(screen.getByText(/answers 2 requests/)).toBeTruthy()
  expect(screen.queryByText('Result')).toBeNull()
})

test('Run は、答えた Request の無い処理の結果を、成功か失敗かと失敗の種類と一緒に Reply と分けて出す', () => {
  const run: Run = {
    ...runs[1]!,
    results: [
      { createdAt: now - 40_000, ok: true, text: 'background task finished' },
      { createdAt: now - 35_000, ok: false, error: 'error_during_execution', text: '' },
    ],
  }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  expect(
    within(screen.getByRole('button', { name: /run-2/ })).getByText('opened pull request 7'),
  ).toBeTruthy()
  fireEvent.click(screen.getByText('run-2'))
  const results = screen.getByRole('region', { name: 'Results that answer no request' })
  expect(within(results).getByText('background task finished', { selector: 'pre' })).toBeTruthy()
  expect(within(results).getByText('Result')).toBeTruthy()
  expect(within(results).getByText('Result failed: error_during_execution')).toBeTruthy()
  expect(within(results).queryByText(/answers/)).toBeNull()
})

const message = (
  id: string,
  text: string,
  ago: number,
  status: HostRequest['status'],
): HostRequest => ({
  _tag: 'request',
  id,
  sessionId: 's-new',
  origin: { _tag: 'user' },
  text,
  receivedAt: now - ago,
  status,
})

const conversation = (messages: Message[]) => {
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{ session: sessions[0]!, messages, runs: [], staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  return screen.getAllByRole('listitem')
}

const answered = (replyId: string): HostRequest['status'] => ({
  _tag: 'answered',
  runId: 'run-2',
  replyId,
})
const reply = (id: string, requestIds: string[], createdAt: number): Reply => ({
  _tag: 'reply',
  id,
  runId: 'run-2',
  createdAt,
  ok: true,
  text: `reply ${id}`,
  requestIds,
})

test('Session の詳細は、Request と Reply を API の記録した順に並べ、時計が戻っても入れ替えず、Request の状態と、処理中が Run に渡したことだけを指すことを出す', () => {
  const items = conversation([
    message('m-1', 'first', 5000, answered('1')),
    {
      ...reply('1', ['m-1'], now - 9000),
      ok: false,
      error: 'error_max_turns',
      text: 'turn limit',
    },
    message('m-2', 'twice', 3000, { _tag: 'unanswered', runId: 'run-2' }),
    message('m-3', 'third', 2000, { _tag: 'delivered', runId: 'run-1' }),
    message('m-4', 'fourth', 1000, { _tag: 'pending', scheduled: true }),
    message('m-5', 'fifth', 500, { _tag: 'pending', scheduled: false }),
  ])
  expect(items).toHaveLength(6)
  const expected = [
    ['Answered', 'first'],
    ['Reply failed: error_max_turns', 'answers 1 request: “first”', 'turn limit'],
    ['No reply', 'twice', 'may have read it, so it is not sent again'],
    ['Handed to run run-1', 'third', 'may not have read it yet'],
    ['Waiting', 'fourth', 'The next run handles it'],
    ['Waiting, no run is scheduled', 'fifth', 'The next message you send to this session'],
  ]
  expected.forEach((parts, i) => {
    for (const part of parts) within(items[i]!).getByText(part, { exact: false })
  })
})

test('Session の詳細は、Reply を記録した位置に置き、答えた Request を参照で挙げる', () => {
  const items = conversation([
    message('m-1', 'A', 3000, answered('1')),
    message('m-2', 'B\nwith a line break', 2000, answered('2')),
    reply('1', ['m-1'], now - 1500),
    message('m-3', 'C', 1000, answered('2')),
    reply('2', ['m-2', 'm-3'], now - 500),
  ])
  const texts = ['A', 'B\nwith a line break', 'reply 1', 'C', 'reply 2']
  texts.forEach((text, i) =>
    within(items[i]!).getByText(text, { selector: 'pre', normalizer: (x) => x }),
  )
  within(items[2]!).getByText('answers 1 request: “A”')
  within(items[4]!).getByText('answers 2 requests: “B with a line break”, “C”')
})

test('Session の詳細は、Remark を記録した位置に Reply と見分けられる形で置き、どの Request にも答えたと示さない', () => {
  const remark = (id: string, text: string): Remark => ({
    _tag: 'remark',
    id,
    runId: 'run-2',
    createdAt: now - 2500,
    text,
  })
  const items = conversation([
    message('m-1', 'A', 3000, answered('1')),
    remark('rm-1', 'looked at 3 of 10 files'),
    message('m-2', 'B', 2000, answered('1')),
    remark('rm-2', 'found the bug'),
    reply('1', ['m-1', 'm-2'], now - 1000),
  ])
  const texts = ['A', 'looked at 3 of 10 files', 'B', 'found the bug', 'reply 1']
  texts.forEach((text, i) => within(items[i]!).getByText(text, { selector: 'pre' }))
  for (const i of [1, 3]) {
    within(items[i]!).getByText('Remark')
    within(items[i]!).getByText(/from run run-2/)
    expect(within(items[i]!).queryByText(/Reply|answers/)).toBeNull()
  }
  within(items[4]!).getByText('Reply')
})

test('Run は、その Run の Remark を記録した順に Reply と分けて出す', () => {
  const run: Run = {
    ...runs[1]!,
    remarks: [
      { _tag: 'remark', id: 'rm-1', runId: 'run-2', createdAt: now - 50_000, text: 'step 1 done' },
      { _tag: 'remark', id: 'rm-2', runId: 'run-2', createdAt: now - 40_000, text: 'step 2 done' },
    ],
  }
  render(<RunsPanel agent="work" runs={[run]} sessions={[]} refresh={refresh} />)
  fireEvent.click(screen.getByText('run-2'))
  const remarks = screen.getByRole('region', { name: 'Remarks' })
  expect(
    within(remarks)
      .getAllByText(/step \d done/, { selector: 'pre' })
      .map((e) => e.textContent),
  ).toEqual(['step 1 done', 'step 2 done'])
  expect(within(remarks).queryByText('opened pull request 7')).toBeNull()
})

test('Session の詳細から、その Session に Message を送れ、送り先の Session を選ぶ欄は出さない', async () => {
  fetching.mockClear()
  const agent = createAgent()
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{ session: sessions[0]!, messages: [], runs: [], staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  const labels = named(agent)
  expect(labels).toContain('Message')
  expect(labels).toContain('Send message')
  expect(labels).not.toContain('Session')
  const written = await agent.act({
    steps: [{ ref: 'Message', action: 'setValue', args: ['keep going'] }],
  })
  expect(written.ok, written.error?.message).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await waitFor(() => expect(fetching).toHaveBeenCalledTimes(1))
  const [input, init] = fetching.mock.calls[0]!
  const request = input instanceof Request ? input : new Request(input, init)
  expect(request.method).toBe('POST')
  expect(new URL(request.url).pathname).toBe('/api/messages')
  expect(await request.json()).toEqual({
    text: 'keep going',
    sessionId: 's-new',
    agent: null,
  })
  await screen.findByRole('alert')
})

const schedules: Schedule[] = [
  {
    id: 'sch-1',
    name: 'morning',
    agent: 'default',
    prompt: 'check the inbox',
    rule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
    maxLatenessMs: 3_600_000,
    status: 'active',
    next: [
      Date.parse('2026-12-09T00:00:00Z'),
      Date.parse('2026-12-10T00:00:00Z'),
      Date.parse('2026-12-11T00:00:00Z'),
    ],
    createdAt: now - 100_000,
    updatedAt: now - 100_000,
  },
  {
    id: 'sch-2',
    name: 'standup',
    agent: 'work',
    prompt: 'prepare the standup',
    rule: {
      kind: 'every',
      every: { weeks: 2 },
      at: '10:30',
      anchor: '2026-01-05',
      weekdays: [1, 3],
      timeZone: 'America/New_York',
    },
    maxLatenessMs: 600_000,
    status: 'paused',
    next: [],
    createdAt: now - 200_000,
    updatedAt: now - 200_000,
  },
  {
    id: 'sch-3',
    name: 'remind',
    agent: 'default',
    prompt: 'call back',
    rule: { kind: 'once', at: '2026-12-05T09:00:00+09:00' },
    maxLatenessMs: 86_400_000,
    status: 'ended',
    next: [],
    createdAt: now - 300_000,
    updatedAt: now - 300_000,
  },
]

const answerWith = (body: unknown, status = 200) => {
  const requests: { method: string; path: string; body: unknown }[] = []
  fetching.mockImplementationOnce(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const text = await request.text()
        requests.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: text === '' ? undefined : JSON.parse(text, (_, v) => v ?? undefined),
        })
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      },
      { preconnect: () => {} },
    ),
  )
  return requests
}

const detailOf = (id: string, occurrences: Occurrence[] = []): ScheduleDetail => ({
  schedule: schedules.find((s) => s.id === id)!,
  occurrences,
})

const noSelection = { select: () => {} }

test('Schedule の一覧に、名前・規則・状態・次の予定の時刻を出し、一時停止中は再開、終わったものは操作を置かない', () => {
  render(<SchedulesPanel agent="work" schedules={schedules} {...noSelection} refresh={refresh} />)
  const rowOf = (name: string) =>
    screen
      .getAllByRole('row')
      .map(cellsOf)
      .find(([first]) => first === name)
  expect(rowOf('morning')).toEqual([
    'morning',
    'default',
    'cron 0 9 * * * (Asia/Tokyo)',
    'active',
    '2026-12-09T09:00:00+09:00',
    'ShowPauseRemove',
  ])
  expect(rowOf('standup')?.slice(1, 5)).toEqual(['work', expect.any(String), 'paused', '—'])
  expect(rowOf('remind')?.slice(3, 5)).toEqual(['ended', '—'])
  expect(screen.queryByRole('button', { name: 'Pause standup' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Resume standup' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Pause remind' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Resume remind' })).toBeNull()
})

test('Schedule の一覧の Show は、その Schedule を選ぶ', () => {
  const selected: (string | undefined)[] = []
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      select={(id) => selected.push(id)}
      refresh={refresh}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Show morning' }))
  expect(selected).toEqual(['sch-1'])
})

test('Schedule の詳細に、依頼の文と次の予定の時刻を 3 件出し、編集の欄に今の値を入れる', () => {
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      detail={detailOf('sch-1')}
      {...noSelection}
      refresh={refresh}
    />,
  )
  expect(screen.getByText('check the inbox', { selector: 'pre' })).toBeTruthy()
  expect(facts()['Next']).toBe(
    '2026-12-09T09:00:00+09:00 2026-12-10T09:00:00+09:00 2026-12-11T09:00:00+09:00',
  )
  expect(facts()['Maximum lateness']).toBe('60 minutes')
  expect(screen.getAllByLabelText<HTMLInputElement>('Name').map((i) => i.value)).toContain(
    'morning',
  )
  expect(screen.getAllByLabelText<HTMLInputElement>('Cron expression')[0]!.value).toBe('0 9 * * *')
  expect(screen.getAllByLabelText<HTMLInputElement>('Time zone (optional)')[0]!.value).toBe(
    'Asia/Tokyo',
  )
})

test('Schedule が無いときと、Host に繋がらないときの表示', () => {
  const { unmount } = render(
    <SchedulesPanel agent="work" schedules={[]} {...noSelection} refresh={refresh} />,
  )
  expect(screen.getByText(/No schedules yet/)).toBeTruthy()
  expect(screen.queryByRole('table')).toBeNull()
  unmount()
  render(<SchedulesPanel agent="work" {...noSelection} refresh={refresh} />)
  expect(screen.getByText('Loading schedules…')).toBeTruthy()
})

test('an agent finds every Schedules control by name and Remove needs a confirmation', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(<SchedulesPanel agent="work" schedules={schedules} {...noSelection} refresh={refresh} />)
  const labels = named(agent)
  for (const label of [
    'Show morning',
    'Pause morning',
    'Remove morning',
    'Resume standup',
    'Name',
    'Prompt',
    'Rule',
    'Cron expression',
    'Time zone (optional)',
    'Maximum lateness in minutes (optional)',
    'Add schedule',
  ])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  const remove = await agent.act({
    steps: [{ ref: 'Remove morning', action: 'press', args: ['Yes, delete morning'] }],
  })
  expect(remove.ok).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Remove morning' }))
  expect(screen.getByText(/The runs and sessions it started stay/)).toBeTruthy()
})

test('一時停止と再開の操作は、その Schedule の操作を Host に送り、一覧を読み直す', async () => {
  let refreshed = 0
  const requests = answerWith({ ...schedules[0]!, status: 'paused', next: [] })
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      {...noSelection}
      refresh={() => Promise.resolve(refreshed++)}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Pause morning' }))
  await waitFor(() => expect(refreshed).toBe(1))
  expect(requests).toEqual([
    { method: 'POST', path: '/api/schedules/sch-1/pause', body: undefined },
  ])

  const resume = answerWith({ ...schedules[1]!, status: 'active' })
  fireEvent.click(screen.getByRole('button', { name: 'Resume standup' }))
  await waitFor(() => expect(refreshed).toBe(2))
  expect(resume).toEqual([{ method: 'POST', path: '/api/schedules/sch-2/resume', body: undefined }])
})

test('Host が断った操作は、理由をその場に出す', async () => {
  answerWith({ _tag: 'ScheduleNotFound', id: 'sch-1' }, 404)
  render(<SchedulesPanel agent="work" schedules={schedules} {...noSelection} refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Pause morning' }))
  expect((await screen.findByRole('alert')).textContent).toContain('no schedule sch-1')
})

test('Schedule の登録は、欄の値を規則にして Host に送り、断られたら理由を出して欄を残す', async () => {
  const requests = answerWith({ ...schedules[0]!, id: 'sch-9', name: 'daily' }, 201)
  let refreshed = 0
  render(
    <SchedulesPanel
      agent="work"
      schedules={[]}
      {...noSelection}
      refresh={() => Promise.resolve(refreshed++)}
    />,
  )
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'daily' } })
  fireEvent.input(screen.getByLabelText('Prompt'), { target: { value: 'say hi' } })
  fireEvent.input(screen.getByLabelText('Maximum lateness in minutes (optional)'), {
    target: { value: '15' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }))
  await waitFor(() => expect(refreshed).toBe(1))
  expect(requests).toEqual([
    {
      method: 'POST',
      path: '/api/schedules',
      body: {
        name: 'daily',
        agent: 'work',
        prompt: 'say hi',
        rule: { kind: 'cron', expression: '0 9 * * *' },
        maxLatenessMs: 900_000,
      },
    },
  ])
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('')

  answerWith({ _tag: 'ScheduleRejected', message: 'the once time is in the past' }, 400)
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'late' } })
  fireEvent.input(screen.getByLabelText('Prompt'), { target: { value: 'p' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }))
  expect((await screen.findByRole('alert')).textContent).toContain('the once time is in the past')
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('late')
})

test('Schedule の登録先は表示中の Agent に固定する', async () => {
  const requests = answerWith({ ...schedules[0]!, id: 'sch-9' }, 201)
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      detail={detailOf('sch-2')}
      {...noSelection}
      refresh={refresh}
    />,
  )
  expect(screen.getByText('Agent', { selector: 'dt' }).nextSibling?.textContent).toBe('work')
  expect(screen.queryByRole('combobox', { name: 'Agent' })).toBeNull()
  fireEvent.input(screen.getAllByLabelText('Name')[1]!, { target: { value: 'daily' } })
  fireEvent.input(screen.getAllByLabelText('Prompt')[1]!, { target: { value: 'say hi' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]!.body).toMatchObject({ name: 'daily', agent: 'work' })
})

test('Schedule の編集は、直していない規則を送らず、直した欄だけを今の値と一緒に送る', async () => {
  const requests = answerWith({ ...schedules[0]!, name: 'evening' })
  let refreshed = 0
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      detail={detailOf('sch-1')}
      {...noSelection}
      refresh={() => Promise.resolve(refreshed++)}
    />,
  )
  const [name] = screen.getAllByLabelText('Name')
  fireEvent.input(name!, { target: { value: 'evening' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(refreshed).toBe(1))
  expect(requests).toEqual([
    {
      method: 'PATCH',
      path: '/api/schedules/sch-1',
      body: { name: 'evening', prompt: 'check the inbox', maxLatenessMs: 3_600_000 },
    },
  ])

  const moved = answerWith({ ...schedules[0]! })
  fireEvent.input(screen.getAllByLabelText('Cron expression')[0]!, {
    target: { value: '0 18 * * 1-5' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(refreshed).toBe(2))
  expect(moved[0]!.body).toMatchObject({
    rule: { kind: 'cron', expression: '0 18 * * 1-5', timeZone: 'Asia/Tokyo' },
  })
})

const run = (id: string, sessionId: string): Run => ({ ...runs[1]!, id, sessionId })

const occurrences: Occurrence[] = [
  {
    id: 'o-3',
    scheduleId: 'sch-1',
    scheduledAt: Date.parse('2026-12-08T00:00:00Z'),
    recordedAt: now - 1_000,
    outcome: { _tag: 'skipped', reason: 'previousRunning' },
  },
  {
    id: 'o-2',
    scheduleId: 'sch-1',
    scheduledAt: Date.parse('2026-12-07T00:00:00Z'),
    recordedAt: now - 2_000,
    outcome: {
      _tag: 'started',
      run: { id: 'run-2', sessionId: 's-old', status: { _tag: 'succeeded' } },
    },
  },
  {
    id: 'o-1',
    scheduleId: 'sch-1',
    scheduledAt: Date.parse('2026-12-06T00:00:00Z'),
    recordedAt: now - 3_000,
    outcome: { _tag: 'skipped', reason: 'late' },
  },
  {
    id: 'o-0',
    scheduleId: 'sch-1',
    scheduledAt: Date.parse('2026-12-05T00:00:00Z'),
    recordedAt: now - 4_000,
    outcome: { _tag: 'started' },
  },
]

test('Schedule の詳細に、Occurrence を渡された順に、始めた Run の状態か見送りの理由と一緒に出す', () => {
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      detail={detailOf('sch-1', occurrences)}
      {...noSelection}
      refresh={refresh}
    />,
  )
  const rows = within(screen.getByRole('table', { name: 'Occurrences list' }))
    .getAllByRole('row')
    .map(cellsOf)
    .filter((cells) => cells.length > 0)
  expect(rows[0]?.[0]).toBe('2026-12-08T09:00:00+09:00')
  expect(rows.map(([, , outcome, runId]) => [outcome, runId])).toEqual([
    ['Skipped: the previous run was still running', '—'],
    ['✓ succeeded', 'run-2'],
    ['Skipped: too late', '—'],
    ['Started; its session was removed', '—'],
  ])
})

test('Occurrence が無い Schedule の詳細は、まだ無いことを出す', () => {
  render(
    <SchedulesPanel
      agent="work"
      schedules={schedules}
      detail={detailOf('sch-1')}
      {...noSelection}
      refresh={refresh}
    />,
  )
  expect(screen.getByText(/No occurrence yet/)).toBeTruthy()
})

test('Occurrence の Show run と Show session は、その Run と Session を開き、Run と Session の表示は元の Schedule を開く', () => {
  const opened: string[] = []
  const navigate = {
    schedule: (id: string) => opened.push(`schedule ${id}`),
    run: (id: string) => opened.push(`run ${id}`),
    session: (id: string) => opened.push(`session ${id}`),
  }
  const { unmount } = render(
    <Navigate.Provider value={navigate}>
      <SchedulesPanel
        agent="work"
        schedules={schedules}
        detail={detailOf('sch-1', occurrences)}
        {...noSelection}
        refresh={refresh}
      />
    </Navigate.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Show run run-2' }))
  fireEvent.click(screen.getByRole('button', { name: 'Show session s-old' }))
  expect(opened).toEqual(['run run-2', 'session s-old'])
  unmount()

  const fromSchedule: Run = {
    ...run('run-9', 's-9'),
    occurrence: { id: 'o-9', scheduleId: 'sch-1' },
  }
  render(
    <Navigate.Provider value={navigate}>
      <RunsPanel agent="work" runs={[fromSchedule]} sessions={[]} focus="run-9" refresh={refresh} />
    </Navigate.Provider>,
  )
  expect(facts()['Occurrence']).toContain('o-9 of schedule sch-1')
  fireEvent.click(screen.getByRole('button', { name: 'Show schedule sch-1' }))
  expect(opened.at(-1)).toBe('schedule sch-1')
})

test('Run の詳細は、Occurrence の Run だけ Occurrence と Schedule を出し、Schedule から移ってきた Run は開いている', () => {
  const plain = run('run-p', 's-p')
  const fromSchedule: Run = {
    ...run('run-o', 's-o'),
    occurrence: { id: 'o-7', scheduleId: 'sch-1' },
  }
  render(
    <RunsPanel
      agent="work"
      runs={[plain, fromSchedule]}
      sessions={[]}
      focus="run-o"
      refresh={refresh}
    />,
  )
  expect(
    screen.getAllByRole('term', { hidden: true }).filter((t) => t.textContent === 'Occurrence'),
  ).toHaveLength(1)
  expect(screen.getByText('o-7')).toBeTruthy()
  expect(screen.getByRole('button', { name: /run-p/, expanded: false })).toBeTruthy()
  expect(screen.getByRole('button', { name: /run-o/, expanded: true })).toBeTruthy()
})

const scheduleRequest = (scheduleRemoved: boolean): HostRequest => ({
  _tag: 'request',
  id: 'q-o',
  sessionId: 's-1',
  origin: {
    _tag: 'occurrence',
    scheduleId: 'sch-1',
    scheduleName: 'morning check',
    scheduledAt: now - 2_000,
    occurrenceId: 'o-7',
    scheduleRemoved,
  },
  text: 'check the inbox',
  receivedAt: now - 1_000,
  status: { _tag: 'answered', runId: 'run-o', replyId: '9' },
})

test('Occurrence の Session の会話は、Occurrence の Request を記録の順に置き、Schedule の名前と予定の時刻を示して Schedule を開ける。Reply はその Request を参照で示す', () => {
  const opened: string[] = []
  const requestReply: Reply = {
    _tag: 'reply',
    id: '9',
    runId: 'run-o',
    createdAt: now - 500,
    ok: true,
    text: 'nothing new in the inbox',
    requestIds: ['q-o'],
  }
  const followUp = message('m-1', 'and the calendar?', 100, { _tag: 'pending', scheduled: true })
  render(
    <Navigate.Provider
      value={{ schedule: (id) => opened.push(id), run: () => {}, session: () => {} }}
    >
      <SessionsPanel
        sessions={sessions}
        detail={{
          session: sessions[0]!,
          messages: [scheduleRequest(false), requestReply, followUp],
          runs: [{ ...run('run-o', 's-1'), occurrence: { id: 'o-7', scheduleId: 'sch-1' } }],
          staleSandbox: false,
        }}
        select={() => {}}
        refresh={refresh}
      />
    </Navigate.Provider>,
  )
  const items = screen.getAllByRole('listitem')
  expect(items).toHaveLength(3)
  within(items[0]!).getByText(/Request from schedule morning check/)
  expect(
    within(items[0]!)
      .getAllByRole('time', { hidden: true })
      .map((t) => t.getAttribute('datetime')),
  ).toContain(new Date(now - 2_000).toISOString())
  within(items[0]!).getByText('check the inbox', { selector: 'pre' })
  within(items[0]!).getByText('Answered')
  within(items[1]!).getByText('nothing new in the inbox')
  within(items[1]!).getByText(/answers 1 request: “check the inbox”/)
  within(items[2]!).getByText('and the calendar?', { selector: 'pre' })
  expect(within(items[0]!).queryByText(/was removed/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show schedule sch-1' }))
  expect(opened).toEqual(['sch-1'])
})

test('Schedule を消した後の Occurrence の Request は、Schedule の名前と予定の時刻を示したまま、Schedule を消したことを示し、Schedule を開くボタンを出さない', () => {
  render(
    <SessionsPanel
      sessions={sessions}
      detail={{
        session: sessions[0]!,
        messages: [scheduleRequest(true)],
        runs: [],
        staleSandbox: false,
      }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  const [item] = screen.getAllByRole('listitem')
  within(item!).getByText(/Request from schedule morning check/)
  within(item!).getByText(/The schedule was removed/)
  expect(
    within(item!)
      .getAllByRole('time', { hidden: true })
      .map((t) => t.getAttribute('datetime')),
  ).toContain(new Date(now - 2_000).toISOString())
  expect(screen.queryByRole('button', { name: 'Show schedule sch-1' })).toBeNull()
})

test('usePoll は読み出し先を替えたら、前の読み出し先の値と遅れた返事を見せない', async () => {
  const answers: Record<string, (v: string) => void> = {}
  const pending = (name: string) => () => new Promise<string>((done) => (answers[name] = done))
  const loadA = pending('A')
  const loadB = pending('B')
  const { result, rerender } = renderHook(({ load }) => usePoll(load, 60_000), {
    initialProps: { load: loadA },
  })
  await act(async () => answers.A?.('A'))
  expect(result.current.value).toBe('A')
  const loadA2 = pending('A2')
  rerender({ load: loadA2 })
  rerender({ load: loadB })
  expect(result.current.value).toBeUndefined()
  await act(async () => answers.B?.('B'))
  await act(async () => answers.A2?.('A2'))
  expect(result.current.value).toBe('B')
})

test('Agent を替えると、同じタブで一覧・送信先・詳細が一緒に切り替わる', async () => {
  const paths: string[] = []
  const listed = [...agents]
  const original = fetching.getMockImplementation()!
  fetching.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = requestOf([input, init])
        const url = new URL(request.url)
        paths.push(url.pathname + url.search)
        const agent = url.searchParams.get('agent')
        switch (url.pathname) {
          case '/api/agents':
            if (request.method === 'POST') {
              const created = { name: 'personal', createdAt: now, default: false }
              listed.push(created)
              return Response.json(created, { status: 201 })
            }
            return Response.json(listed)
          case '/api/runs':
            return Response.json(runs)
          case '/api/sessions':
            return Response.json(sessions.filter((s) => !agent || s.agent === agent))
          case '/api/sessions/s-new':
            return Response.json({
              session: sessions[0],
              messages: [],
              runs: [],
              staleSandbox: false,
            })
          default:
            return Response.json([])
        }
      },
      { preconnect: () => {} },
    ),
  )
  try {
    const user = createAgent()
    render(<App />)
    const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))
    const open = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    await screen.findByRole('tab', { name: 'Grants', selected: true })
    expect(named(user)).toContain('work')
    expect(paths).toContain('/api/grants?agent=default')
    open(/^work$/)
    await waitFor(() => expect(paths).toContain('/api/grants?agent=work'))
    tab('Actions')
    await waitFor(() => expect(paths).toContain('/api/actions?agent=work'))
    tab('Sessions')
    open(/^Show s-new$/)
    await screen.findByRole('button', { name: 'Send message' })
    open(/^default/i)
    await screen.findByRole('button', { name: 'Show s-b' })
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    expect(screen.queryByText('s-new')).toBeNull()
    tab('Runs')
    expect(screen.queryByText(/run-1/)).toBeNull()
    fireEvent.input(screen.getByLabelText('Message'), { target: { value: 'private' } })
    open(/^work$/)
    await screen.findByText(/run-1/)
    expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe('')
    expect(screen.queryByText(/run-2/)).toBeNull()
    expect(paths).toContain('/api/schedules?agent=work')
    open(/^All activity$/)
    await screen.findByText(/run-2/)
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Grants' })).toBeNull()
    tab('Schedules')
    expect(screen.queryByRole('button', { name: 'Add schedule' })).toBeNull()
    open(/^New agent$/)
    fireEvent.input(screen.getByLabelText('Agent name'), { target: { value: 'personal' } })
    open(/^Create agent$/)
    await screen.findByRole('heading', { name: 'personal' })
    await screen.findByRole('button', { name: 'Add a shared connection' })
    expect(paths).toContain('/api/grants?agent=personal')
    open(/^Add a shared connection$/)
    expect(screen.getByRole('heading', { name: 'Connections' })).toBeTruthy()
  } finally {
    fetching.mockImplementation(original)
  }
})
