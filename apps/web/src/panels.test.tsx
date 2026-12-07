import { afterAll, afterEach, expect, test } from 'bun:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Connection, Run, Template, Workspace } from '@kurumi/host-api'

declare global {
  // oxlint-disable-next-line no-underscore-dangle -- ui-sdk が読む名前
  var __UI_SDK_STRICT__: boolean | undefined
}

GlobalRegistrator.register()
// oxlint-disable-next-line no-underscore-dangle -- ui-sdk が読む名前
globalThis.__UI_SDK_STRICT__ = true
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []

const { cleanup, fireEvent, render, screen, within } = await import('@testing-library/react')
const { createAgent } = await import('@ui-sdk/react/agent')
const { ActionsPanel, ConnectionsPanel, DeniedHostsPanel, HostPanel, RunsPanel, WorkspacesPanel } =
  await import('./panels.tsx')
const { KurumiInstructionsPanel, UserInstructionsPanel } = await import('./instructions.tsx')

afterEach(cleanup)
afterAll(async () => {
  cleanup()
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
    plugin: 'github',
    destinations: [
      {
        host: 'api.github.com',
        port: 443,
        attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
      },
    ],
  },
]
const templates: Template[] = connections.map((c) => ({ ...c, secretPrefix: '' }))
const now = Date.now()
const runs: Run[] = [
  {
    id: 'run-1',
    prompt: 'summarize the repo',
    connectionNames: ['anthropic'],
    plugins: [],
    workspaceId: 'aaaaaaaaaaaa',
    sessionId: 's-new',
    startedAt: now - 5000,
    status: { _tag: 'running' },
    events: [],
    toolCalls: [],
  },
  {
    id: 'run-2',
    prompt: 'open a pull request',
    connectionNames: ['anthropic', 'github'],
    plugins: ['github'],
    workspaceId: 'aaaaaaaaaaaa',
    sessionId: 's-old',
    startedAt: now - 90_000,
    finishedAt: now - 30_000,
    status: { _tag: 'succeeded', result: 'done' },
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
    prompt: 'break things',
    connectionNames: [],
    plugins: [],
    workspaceId: 'bbbbbbbbbbbb',
    sessionId: 's-b',
    startedAt: now - 3_600_000,
    finishedAt: now - 3_500_000,
    status: { _tag: 'failed', reason: 'boom' },
    events: [{ kind: 'refused', status: 403, host: 'evil.test', port: 443 }],
    toolCalls: [],
  },
]
const workspaces: Workspace[] = [
  {
    id: 'aaaaaaaaaaaa',
    createdAt: now - 100_000,
    sessionId: 's-new',
    files: '/h/workspaces/aaaaaaaaaaaa/files',
    runningRunId: 'run-1',
  },
  { id: 'bbbbbbbbbbbb', createdAt: now - 4_000_000, sessionId: 's-b', files: '/h/b/files' },
]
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

test('an agent finds every Denied Hosts control by name and can fill the form', async () => {
  const agent = createAgent()
  render(<DeniedHostsPanel hosts={['a.example.test', '::1']} refresh={refresh} />)

  const labels = named(agent)
  for (const label of [
    'Host name or IP address',
    'Add denied host',
    'Edit a.example.test',
    'Remove a.example.test',
    'Edit ::1',
    'Remove ::1',
  ]) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  }

  const result = await agent.act({
    steps: [{ ref: 'Host name or IP address', action: 'setValue', args: ['b.example.test'] }],
  })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByLabelText<HTMLInputElement>('Host name or IP address').value).toBe(
    'b.example.test',
  )
})

test('Edit swaps the row for an input with Save and Cancel, and Cancel brings the name back', () => {
  render(<DeniedHostsPanel hosts={['a.example.test']} refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Edit a.example.test' }))
  expect(screen.getByLabelText<HTMLInputElement>('New name for a.example.test').value).toBe(
    'a.example.test',
  )
  expect(screen.getByRole('button', { name: 'Save a.example.test' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel a.example.test' }))
  expect(screen.queryByLabelText('New name for a.example.test')).toBeNull()
  expect(screen.getByRole('button', { name: 'Edit a.example.test' })).toBeTruthy()
})

test('a failed Save shows its message in the row and keeps the draft; Escape closes the row', async () => {
  render(<DeniedHostsPanel hosts={['a.example.test']} refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Edit a.example.test' }))
  await createAgent().act({
    steps: [{ ref: 'New name for a.example.test', action: 'setValue', args: ['b.example.test'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save a.example.test' }))
  const alert = await screen.findByRole('alert')
  expect(alert.closest('li')).not.toBeNull()
  expect(screen.getByLabelText<HTMLInputElement>('New name for a.example.test').value).toBe(
    'b.example.test',
  )
  fireEvent.keyDown(screen.getByLabelText('New name for a.example.test'), { key: 'Escape' })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'Edit a.example.test' })).toBeTruthy()
})

test('a failed Denied Hosts call shows its message in an alert and keeps the form', async () => {
  render(<DeniedHostsPanel hosts={[]} refresh={refresh} />)
  expect(screen.getByText('No denied hosts yet. Runs can reach any public host.')).toBeTruthy()
  await createAgent().act({
    steps: [{ ref: 'Host name or IP address', action: 'setValue', args: ['b.example.test'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add denied host' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Host')
  expect(screen.getByLabelText<HTMLInputElement>('Host name or IP address').value).toBe(
    'b.example.test',
  )
})

test('an agent finds every Runs control by name and can write a prompt', async () => {
  const agent = createAgent()
  render(
    <RunsPanel runs={runs} connections={connections} workspaces={workspaces} refresh={refresh} />,
  )

  const labels = named(agent)
  for (const label of ['Prompt', 'Workspace', 'anthropic', 'github', 'Start run']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  }
  expect(labels.filter((l) => l?.includes('run-2'))).toHaveLength(1)

  const result = await agent.act({
    steps: [{ ref: 'Prompt', action: 'setValue', args: ['hello'] }],
  })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Prompt').value).toBe('hello')
})

test('the Host panel says when the Host cannot be reached', () => {
  render(<HostPanel error="cannot reach the Host" />)
  expect(screen.getByRole('alert').textContent).toContain('cannot reach the Host')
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
  const rows = screen.getAllByRole('row').map((r) => r.textContent)
  expect(rows).toContain('githubissue.getreadGet an issue')
  expect(rows).toContain('githubissue.commentwriteAdd a comment')
  unmount()

  render(<ActionsPanel error="docker: command not found" />)
  expect(screen.getByRole('alert').textContent).toContain('docker: command not found')
  expect(screen.queryByRole('table')).toBeNull()
})

test('a Run shows its Plugins, and says the gateway events are HTTP observations', () => {
  render(<RunsPanel runs={runs} connections={connections} workspaces={[]} refresh={refresh} />)
  expect(screen.getAllByText('Plugins').length).toBeGreaterThan(0)
  expect(screen.getAllByText(/do not show which Action ran/).length).toBeGreaterThan(0)
})

const row = (host: string) => screen.getByText(host).closest('tr')!.textContent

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
  render(<RunsPanel runs={[run]} connections={connections} workspaces={[]} refresh={refresh} />)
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
      { id: 't2', name: 'Read', input: { file_path: '/work/a.ts' }, startedAt: now },
    ],
  }
  render(<RunsPanel runs={[run]} connections={connections} workspaces={[]} refresh={refresh} />)
  expect(screen.getAllByText('/work/a.ts').map((e) => e.tagName)).not.toContain('PRE')
  expect(screen.getAllByText('running').map((e) => e.getAttribute('data-state'))).toContain(
    'running',
  )
  expect(screen.queryByText('issue body')).toBeNull()
  fireEvent.click(screen.getByText("codemode exec ' await github.issue.get({ number: 1 }) '"))
  expect(screen.getByText(command, { normalizer: (x) => x }).tagName).toBe('PRE')
  expect(screen.getByText('issue body')).toBeTruthy()
  expect(screen.getByText('succeeded')).toBeTruthy()
})

test('Workspace の一覧から詳細を開き、有効な Session と、Session ごとにまとめた Run を見せる', () => {
  const opened: (string | undefined)[] = []
  const agent = createAgent()
  render(
    <WorkspacesPanel
      workspaces={workspaces}
      detail={{ workspace: workspaces[0]!, runs: runs.slice(0, 2), staleSandbox: true }}
      select={(id) => opened.push(id)}
      refresh={refresh}
    />,
  )
  expect(named(agent)).toContain('Show bbbbbbbbbbbb')
  fireEvent.click(screen.getByRole('button', { name: 'Show bbbbbbbbbbbb' }))
  expect(opened).toEqual(['bbbbbbbbbbbb'])
  const active = screen.getByRole('region', { name: 'Session s-new (active)' })
  expect(within(active).getByText('run-1')).toBeTruthy()
  expect(within(active).queryByText('run-2')).toBeNull()
  const old = screen.getByRole('region', { name: 'Session s-old' })
  expect(within(old).getByText('run-2')).toBeTruthy()
  expect(screen.getByText('/h/workspaces/aaaaaaaaaaaa/files')).toBeTruthy()
  expect(screen.getByText('Old agent sandbox').nextSibling?.textContent).toBe('Not confirmed gone')
})

test('Workspace の詳細でリセットを選べ、Agent は確かめずにリセットできない', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(
    <WorkspacesPanel
      workspaces={workspaces}
      detail={{ workspace: workspaces[0]!, runs: runs.slice(0, 2), staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  expect(named(agent)).toContain('Reset aaaaaaaaaaaa')
  const reset = await agent.act({
    steps: [{ ref: 'Reset aaaaaaaaaaaa', action: 'press', args: ['Yes, reset aaaaaaaaaaaa'] }],
  })
  expect(reset.ok).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Reset aaaaaaaaaaaa' }))
  expect(screen.getByText('Reset the session of workspace aaaaaaaaaaaa?')).toBeTruthy()
  expect(screen.getByText(/files and past runs stay/)).toBeTruthy()
})

test('動いている Run の詳細にだけ、止める操作を名前付きで置く', () => {
  const agent = createAgent()
  render(
    <RunsPanel runs={runs} connections={connections} workspaces={workspaces} refresh={refresh} />,
  )
  const labels = named(agent)
  expect(labels).toContain('Stop run-1')
  expect(labels.filter((l) => l?.startsWith('Stop '))).toEqual(['Stop run-1'])
})

test('止まった Run は、失敗ではなく中断として、誰が止めたかを見せる', () => {
  const run: Run = { ...runs[2]!, id: 'run-host', status: { _tag: 'interrupted', by: 'host' } }
  render(<RunsPanel runs={[run]} connections={connections} workspaces={[]} refresh={refresh} />)
  expect(screen.getByText('interrupted')).toBeTruthy()
  fireEvent.click(screen.getByText('break things'))
  expect(screen.getAllByText(/Interrupted because the Host stopped/).length).toBeGreaterThan(0)
  expect(screen.queryByText('Failure reason')).toBeNull()
})

test('Workspace の詳細に削除の操作を置き、Agent は確かめずに消せない', async () => {
  const agent = createAgent({ allow: (step) => !step.confirm })
  render(
    <WorkspacesPanel
      workspaces={workspaces}
      detail={{ workspace: workspaces[1]!, runs: [], staleSandbox: false }}
      select={() => {}}
      refresh={refresh}
    />,
  )
  expect(named(agent)).toContain('Remove workspace bbbbbbbbbbbb')
  const remove = await agent.act({
    steps: [
      {
        ref: 'Remove workspace bbbbbbbbbbbb',
        action: 'press',
        args: ['Yes, delete workspace bbbbbbbbbbbb'],
      },
    ],
  })
  expect(remove.ok).toBe(false)
})

test('Denied Hosts を読めないときは、ファイルの場所と行番号の理由を alert で出す', () => {
  render(
    <DeniedHostsPanel
      error="/home/denied-hosts:2: not a host name or IP address: not a host!"
      refresh={refresh}
    />,
  )
  expect(screen.getByRole('alert').textContent).toContain('denied-hosts:2')
  expect(screen.queryByText(/Loading denied hosts/)).toBeNull()
})

test('Kurumi Instructions shows each file read-only', () => {
  render(<KurumiInstructionsPanel files={[{ path: 'CLAUDE.md', content: 'be kind' }]} />)
  expect(screen.getByText('CLAUDE.md')).toBeTruthy()
  expect(screen.getByText('be kind')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
})

const entries = [{ path: 'CLAUDE.md', hash: 'h1', size: 7 }]

test('opening a file, editing and saving sends the hash read when it was opened', async () => {
  const writes: unknown[][] = []
  const io = {
    read: async () => ({ content: 'old', hash: 'h1' }),
    write: async (...args: unknown[]) => (writes.push(args), { hash: 'h2' }),
    remove: async () => {},
  }
  render(<UserInstructionsPanel entries={entries} refresh={refresh} io={io} />)
  fireEvent.click(screen.getByRole('button', { name: 'Open CLAUDE.md' }))
  const box = await screen.findByLabelText<HTMLTextAreaElement>('Content of CLAUDE.md')
  expect(box.value).toBe('old')
  await createAgent().act({
    steps: [{ ref: 'Content of CLAUDE.md', action: 'setValue', args: ['new'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save CLAUDE.md' }))
  await screen.findByRole('button', { name: 'Reload CLAUDE.md' })
  expect(writes).toEqual([['CLAUDE.md', 'new', 'h1']])
})

test('a conflicting save shows the message, keeps the draft, and Reload brings the latest', async () => {
  let content = 'theirs'
  const io = {
    read: async () => ({ content, hash: 'h1' }),
    write: async () => {
      throw new Error('CLAUDE.md changed since you opened it')
    },
    remove: async () => {},
  }
  render(<UserInstructionsPanel entries={entries} refresh={refresh} io={io} />)
  fireEvent.click(screen.getByRole('button', { name: 'Open CLAUDE.md' }))
  await screen.findByLabelText('Content of CLAUDE.md')
  await createAgent().act({
    steps: [{ ref: 'Content of CLAUDE.md', action: 'setValue', args: ['mine'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save CLAUDE.md' }))
  expect((await screen.findByRole('alert')).textContent).toContain('changed since you opened it')
  expect(screen.getByLabelText<HTMLTextAreaElement>('Content of CLAUDE.md').value).toBe('mine')
  content = 'latest'
  fireEvent.click(screen.getByRole('button', { name: 'Reload CLAUDE.md' }))
  await screen.findByDisplayValue('latest')
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a new file is written without a hash', async () => {
  const writes: unknown[][] = []
  const io = {
    read: async () => ({ content: '', hash: '' }),
    write: async (...args: unknown[]) => (writes.push(args), { hash: 'h9' }),
    remove: async () => {},
  }
  render(<UserInstructionsPanel entries={[]} refresh={refresh} io={io} />)
  await createAgent().act({
    steps: [{ ref: 'New file path', action: 'setValue', args: ['skills/a/SKILL.md'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Create file' }))
  await createAgent().act({
    steps: [{ ref: 'Content of skills/a/SKILL.md', action: 'setValue', args: ['hi'] }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save skills/a/SKILL.md' }))
  await screen.findByRole('button', { name: 'Reload skills/a/SKILL.md' })
  expect(writes).toEqual([['skills/a/SKILL.md', 'hi', undefined]])
})

test('Delete asks first and sends the hash; a rejection is shown', async () => {
  const removed: unknown[][] = []
  const io = {
    read: async () => ({ content: 'x', hash: 'h1' }),
    write: async () => ({ hash: 'h1' }),
    remove: async (...args: unknown[]) => (
      removed.push(args),
      Promise.reject(new Error('too many files'))
    ),
  }
  render(<UserInstructionsPanel entries={entries} refresh={refresh} io={io} />)
  fireEvent.click(screen.getByRole('button', { name: 'Open CLAUDE.md' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete CLAUDE.md' }))
  expect(removed).toEqual([])
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, delete CLAUDE.md' }))
  expect((await screen.findByRole('alert')).textContent).toContain('too many files')
  expect(removed).toEqual([['CLAUDE.md', 'h1']])
})

const withReflection = (userInstructions: Run['userInstructions']): Run => ({
  id: 'run-ui',
  prompt: 'edit my instructions',
  connectionNames: [],
  plugins: [],
  workspaceId: 'aaaaaaaaaaaa',
  sessionId: 's-ui',
  startedAt: now,
  status: { _tag: 'running' },
  events: [],
  toolCalls: [],
  userInstructions,
})

test('a Run lists reflected changes and explains why nothing was reflected', () => {
  const first = render(
    <RunsPanel
      runs={[
        withReflection({
          _tag: 'reflected',
          changes: [
            { path: 'CLAUDE.md', kind: 'modified', result: 'applied' },
            {
              path: 'skills/a/SKILL.md',
              kind: 'added',
              result: 'conflict',
              reason: 'changed elsewhere',
            },
          ],
        }),
      ]}
      connections={connections}
      workspaces={[]}
      refresh={refresh}
    />,
  )
  const table = screen.getByRole('region', { name: 'User Instructions changes' })
  for (const text of ['CLAUDE.md', 'modified', 'applied', 'conflict', 'changed elsewhere'])
    expect(within(table).getAllByText(text).length).toBeGreaterThan(0)
  expect(first.container.textContent).not.toContain('agent made')
  cleanup()
  render(
    <RunsPanel
      runs={[withReflection({ _tag: 'notReflected', reason: 'sandboxNotRemoved' })]}
      connections={connections}
      workspaces={[]}
      refresh={refresh}
    />,
  )
  expect(
    screen.getByText(/agent sandbox was not confirmed removed, so nothing was applied/),
  ).toBeTruthy()
})
