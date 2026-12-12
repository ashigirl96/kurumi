import {
  type Action,
  type Agent,
  type Connection,
  type Grant,
  type HostStatus,
  type Message,
  type Occurrence,
  type Remark,
  type Reply,
  type Request,
  type RequestStatus,
  type Run,
  type Schedule,
  type ScheduleDetail,
  type ScheduleRule,
  type ScheduleRuleInput,
  type Session,
  type SessionDetail,
  type Template,
  type ToolCall,
  describeRule,
  formatScheduleTime,
  toolCallLimits,
} from '@kurumi/host-api'
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Button } from '@ui-sdk/react/button'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '@ui-sdk/react/password-input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Textarea } from '@ui-sdk/react/textarea'
import { Match } from 'effect'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'

import { absoluteTime, relativeTime } from './format.ts'
import { host } from './host.ts'

export const Navigate = createContext({
  schedule: (_id: string) => {},
  run: (_id: string) => {},
  session: (_id: string) => {},
})

type Destinations = Pick<Connection, 'destinations'>

const destinations = (c: Destinations) => c.destinations.map((d) => `${d.host}:${d.port}`)

const Time = ({ ms }: { ms: number }) => (
  <time dateTime={new Date(ms).toISOString()} title={absoluteTime(ms)}>
    {relativeTime(ms, Date.now())}
  </time>
)

const InlineError = ({ message }: { message?: string | undefined }) =>
  message ? (
    <p role="alert" className="error">
      <span aria-hidden="true">⚠ </span>
      {message}
    </p>
  ) : null

const PanelHead = ({ title, children }: { title: string; children: ReactNode }) => (
  <header className="panel-head">
    <h2>{title}</h2>
    <p className="muted">{children}</p>
  </header>
)

const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>

const ScrollTable = ({ label, children }: { label: string; children: ReactNode }) => (
  <div role="region" aria-label={label} tabIndex={0} className="scroll">
    <table>
      <caption className="sr-only">{label}</caption>
      {children}
    </table>
  </div>
)

const statusMark = { running: '●', succeeded: '✓', failed: '✕', interrupted: '■' } as const

const StatusBadge = ({ status }: { status: Run['status']['_tag'] }) => (
  <span className="badge" data-status={status}>
    <span aria-hidden="true">{statusMark[status]}</span> {status}
  </span>
)

const requestState = {
  pending: 'running',
  delivered: 'running',
  answered: 'succeeded',
  unanswered: 'failed',
} as const

const requestLabel = (status: RequestStatus) =>
  Match.valueTags(status, {
    pending: (s) => (s.scheduled ? 'Waiting' : 'Waiting, no run is scheduled'),
    delivered: (s) => `Handed to run ${s.runId}`,
    answered: () => 'Answered',
    unanswered: () => 'No reply',
  })

const requestNote = (status: RequestStatus) =>
  Match.valueTags(status, {
    pending: (s) =>
      s.scheduled
        ? 'The next run handles it, oldest first.'
        : 'The next message you send to this session starts a run that handles it.',
    delivered: () => 'The agent may not have read it yet.',
    answered: () => '',
    unanswered: () => 'The agent may have read it, so it is not sent again.',
  })

const excerpt = (text: string) => {
  const line = text.replaceAll(/\s+/g, ' ')
  return `“${line.length > 40 ? `${line.slice(0, 40)}…` : line}”`
}

const ReplyView = ({
  reply,
  answeredTexts,
}: {
  reply: Reply
  answeredTexts?: readonly string[]
}) => (
  <div className="stack">
    <p>
      <span className="badge" data-state={reply.ok ? 'succeeded' : 'failed'}>
        {reply.ok ? 'Reply' : `Reply failed: ${reply.error ?? 'unknown'}`}
      </span>{' '}
      <span className="muted">
        answers {reply.requestIds.length} {reply.requestIds.length === 1 ? 'request' : 'requests'}
        {answeredTexts === undefined ? '' : `: ${answeredTexts.map(excerpt).join(', ')}`}{' '}
        <Time ms={reply.createdAt} />
      </span>
    </p>
    <pre className={reply.ok ? undefined : 'error'}>{reply.text}</pre>
  </div>
)

/** 途中の発言なので、Reply の成否の色を付けない */
const RemarkView = ({ remark }: { remark: Remark }) => (
  <div className="stack">
    <p>
      <span className="badge">Remark</span>{' '}
      <span className="muted">
        from run {remark.runId} <Time ms={remark.createdAt} />
      </span>
    </p>
    <pre>{remark.text}</pre>
  </div>
)

const Origin = ({ request }: { request: Request }) => {
  const navigate = useContext(Navigate)
  const o = request.origin
  return o._tag === 'user' ? (
    <span className="muted">
      Request <Time ms={request.receivedAt} />
    </span>
  ) : (
    <>
      <span className="muted">
        Request from schedule {o.scheduleName}, scheduled for <Time ms={o.scheduledAt} />
        {o.scheduleRemoved ? '. The schedule was removed.' : ''}
      </span>{' '}
      {o.scheduleRemoved ? null : (
        <Button
          aria-label={`Show schedule ${o.scheduleId}`}
          onClick={() => navigate.schedule(o.scheduleId)}
        >
          Show schedule
        </Button>
      )}
    </>
  )
}

const RequestView = ({ request }: { request: Request }) => (
  <div className="card stack">
    <p>
      <span className="badge" data-state={requestState[request.status._tag]}>
        {requestLabel(request.status)}
      </span>{' '}
      <Origin request={request} />
    </p>
    <pre>{request.text}</pre>
    {requestNote(request.status) ? <p className="muted">{requestNote(request.status)}</p> : null}
  </div>
)

/** Host の記録した順だけで並べる。時計は戻りうるので、時刻では並べ替えない */
const Conversation = ({ messages }: { messages: readonly Message[] }) => {
  const textOf = new Map(messages.map((m) => [m.id, m.text]))
  return messages.length === 0 ? (
    <Empty>No messages in this session yet.</Empty>
  ) : (
    <ol className="stack conversation">
      {messages.map((m) => (
        <li key={`${m._tag}-${m.id}`}>
          {Match.valueTags(m, {
            request: (r) => <RequestView request={r} />,
            reply: (r) => (
              <ReplyView
                reply={r}
                answeredTexts={r.requestIds.flatMap((id) => textOf.get(id) ?? [])}
              />
            ),
            remark: (r) => <RemarkView remark={r} />,
          })}
        </li>
      ))}
    </ol>
  )
}

export const HostPanel = ({
  status,
  error,
}: {
  status?: HostStatus | undefined
  error?: string
}) => (
  <section aria-label="Host" className="stack">
    <PanelHead title="Host">
      The Kurumi process that runs agents and keeps your connections.
    </PanelHead>
    <InlineError message={error} />
    {status ? (
      <dl className="facts">
        <div>
          <dt>Home</dt>
          <dd className="mono">{status.home}</dd>
        </div>
        <div>
          <dt>PID</dt>
          <dd className="mono">{status.pid}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>
            <Time ms={status.startedAt} />
          </dd>
        </div>
        <div>
          <dt>Running runs</dt>
          <dd className="mono">{status.runningRuns}</dd>
        </div>
        <div>
          <dt>Leftover agent sandboxes</dt>
          <dd className="mono">
            {status.leftoverSandboxes === 'unknown'
              ? 'Unknown (Docker unreachable)'
              : status.leftoverSandboxes}
          </dd>
        </div>
      </dl>
    ) : error ? null : (
      <Empty>Connecting to the Host…</Empty>
    )}
  </section>
)

const defaultLabel = (a: Agent) => (a.default ? `${a.name} (default)` : a.name)

/** `all` を渡すと、先頭に Agent を絞らない選択肢を置き、その値は `undefined` になる */
const AgentSelect = ({
  agents,
  value,
  onChange,
  all,
}: {
  agents: readonly Agent[]
  value: string | undefined
  onChange: (name: string | undefined) => void
  all?: string
}) => {
  const allValue = ' all'
  const items = [
    ...(all === undefined ? [] : [{ value: allValue, label: all }]),
    ...agents.map((a) => ({ value: a.name, label: defaultLabel(a) })),
  ]
  const shown = value ?? (all === undefined ? agents.find((a) => a.default)?.name : allValue)
  return (
    <Field>
      <FieldLabel>Agent</FieldLabel>
      <Select
        items={items}
        value={shown ?? null}
        onValueChange={(v) => v !== null && onChange(v === allValue ? undefined : v)}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((i) => (
            <SelectItem key={i.value} value={i.value}>
              {i.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

export const AgentsPanel = ({
  agents,
  refresh,
}: {
  agents?: readonly Agent[] | undefined
  refresh: () => Promise<unknown>
}) => {
  const [name, setName] = useState('')
  const [message, setMessage] = useState<string>()
  const act = (call: () => Promise<unknown>) =>
    call().then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  return (
    <section aria-label="Agents" className="stack">
      <PanelHead title="Agents">
        An agent is the unit of isolation: its own agent home, sessions, schedules and Grants. A new
        agent has no Grant, so it cannot start a run until a Grant for the model API is added. The
        default agent is used wherever no agent is given.
      </PanelHead>
      {agents === undefined ? (
        <Empty>Loading agents…</Empty>
      ) : (
        <ScrollTable label="Agents list">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Default</th>
              <th scope="col">Created</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.name}>
                <td className="mono">{a.name}</td>
                <td>{a.default ? 'Default' : ''}</td>
                <td>
                  <Time ms={a.createdAt} />
                </td>
                <td className="actions">
                  {a.default ? null : (
                    <Button
                      aria-label={`Make ${a.name} the default Agent`}
                      onClick={() =>
                        void act(() =>
                          host((h) => h.agents.setDefault({ payload: { name: a.name } })),
                        )
                      }
                    >
                      Make default
                    </Button>
                  )}
                  {a.default ? null : (
                    <AlertDialog
                      onOpenChange={(open, details) => {
                        if (!open && details.returnValue === 'confirm')
                          void act(() => host((h) => h.agents.remove({ params: { name: a.name } })))
                      }}
                    >
                      <AlertDialogTrigger aria-label={`Delete ${a.name}`}>
                        Delete
                      </AlertDialogTrigger>
                      <AlertDialogBackdrop />
                      <AlertDialogContent>
                        <div data-slot="stack">
                          <AlertDialogTitle>Delete agent {a.name}?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Its agent home, sessions, schedules and Grants are deleted. It cannot be
                            deleted while one of its runs or shells is running.
                          </AlertDialogDescription>
                        </div>
                        <div data-slot="row">
                          <AlertDialogClose>Keep {a.name}</AlertDialogClose>
                          <AlertDialogClose
                            data-variant="destructive"
                            value="confirm"
                            data-agent-confirm={`Deletes the ${a.name} agent, its agent home, sessions, schedules and Grants`}
                          >
                            Yes, delete {a.name}
                          </AlertDialogClose>
                        </div>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </ScrollTable>
      )}
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault()
          void act(() =>
            host((h) => h.agents.create({ payload: { name } })).then(() => setName('')),
          )
        }}
      >
        <h2>Create an agent</h2>
        <Field>
          <FieldLabel>Agent name</FieldLabel>
          <Input
            value={name}
            onValueChange={setName}
            placeholder="lowercase letters, digits and hyphens; it cannot be changed"
          />
        </Field>
        <InlineError message={message} />
        <div>
          <Button type="submit" data-variant="solid">
            Create agent
          </Button>
        </div>
      </form>
    </section>
  )
}

const ConnectionRow = ({
  connection,
  remove,
}: {
  connection: Connection
  remove: (name: string) => void
}) => (
  <tr>
    <td className="mono">{connection.name}</td>
    <td className="mono">{destinations(connection).join(' ')}</td>
    <td className="mono">{connection.plugin?.name ?? '—'}</td>
    <td className="actions">
      <AlertDialog
        onOpenChange={(open, details) => {
          if (!open && details.returnValue === 'confirm') remove(connection.name)
        }}
      >
        <AlertDialogTrigger aria-label={`Remove ${connection.name}`}>Remove</AlertDialogTrigger>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          <div data-slot="stack">
            <AlertDialogTitle>Remove connection {connection.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its stored secret and its Grants are deleted. The runs and shells of every agent that
              had a Grant for it stop.
            </AlertDialogDescription>
          </div>
          <div data-slot="row">
            <AlertDialogClose>Keep {connection.name}</AlertDialogClose>
            <AlertDialogClose
              data-variant="destructive"
              value="confirm"
              data-agent-confirm={`Deletes the ${connection.name} connection, its Grants and its stored secret`}
            >
              Yes, delete {connection.name}
            </AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </td>
  </tr>
)

const GrantRow = ({
  grant,
  setPluginEnabled,
  revoke,
}: {
  grant: Grant
  setPluginEnabled: (connection: string, enabled: boolean) => void
  revoke: (connection: string) => void
}) => (
  <tr>
    <td className="mono">{grant.connection}</td>
    <td className="mono">{destinations(grant).join(' ')}</td>
    <td className="mono">
      {grant.plugin ? (
        <>
          <Switch
            aria-label={`Enable plugin ${grant.plugin.name} of ${grant.connection}`}
            checked={grant.plugin.enabled}
            onCheckedChange={(next) => setPluginEnabled(grant.connection, next)}
          >
            <SwitchThumb />
          </Switch>{' '}
          {grant.plugin.name}
        </>
      ) : (
        '—'
      )}
    </td>
    <td className="actions">
      <AlertDialog
        onOpenChange={(open, details) => {
          if (!open && details.returnValue === 'confirm') revoke(grant.connection)
        }}
      >
        <AlertDialogTrigger aria-label={`Revoke ${grant.connection}`}>Revoke</AlertDialogTrigger>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          <div data-slot="stack">
            <AlertDialogTitle>Revoke the Grant of {grant.connection}?</AlertDialogTitle>
            <AlertDialogDescription>
              The agent's runs and shells, including ones preparing, stop now, and later ones cannot
              use it.
            </AlertDialogDescription>
          </div>
          <div data-slot="row">
            <AlertDialogClose>Keep {grant.connection}</AlertDialogClose>
            <AlertDialogClose
              data-variant="destructive"
              value="confirm"
              data-agent-confirm={`Revokes the Grant of ${grant.connection}`}
            >
              Yes, revoke {grant.connection}
            </AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </td>
  </tr>
)

export const ConnectionsPanel = ({
  connections,
  templates,
  refresh,
}: {
  connections?: readonly Connection[] | undefined
  templates: readonly Template[]
  refresh: () => Promise<unknown>
}) => {
  const [template, setTemplate] = useState('anthropic')
  const [name, setName] = useState('')
  const [secret, setSecret] = useState('')
  const [replaceName, setReplaceName] = useState<string>()
  const [replacement, setReplacement] = useState('')
  const [message, setMessage] = useState<string>()
  const act = (call: () => Promise<unknown>) =>
    call().then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  const replaceItems = (connections ?? []).map((c) => ({ value: c.name, label: c.name }))
  const replaceTarget =
    replaceName !== undefined && replaceItems.some((i) => i.value === replaceName)
      ? replaceName
      : replaceItems[0]?.value
  const items = templates.map((t) => ({
    value: t.name,
    label: `${t.name} (${destinations(t).join(' ')})`,
  }))

  return (
    <section aria-label="Connections" className="stack">
      <PanelHead title="Connections">
        Secrets the Credential Gateway attaches to requests for their destinations. Adding a
        connection grants nothing: an agent uses a connection only through a Grant.
      </PanelHead>
      {connections === undefined ? (
        <Empty>Loading connections…</Empty>
      ) : connections.length === 0 ? (
        <Empty>No connections yet. Add one below.</Empty>
      ) : (
        <ScrollTable label="Connections list">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Destinations</th>
              <th scope="col">Plugin</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {connections.map((c) => (
              <ConnectionRow
                key={c.name}
                connection={c}
                remove={(n) =>
                  void act(() => host((h) => h.connections.remove({ params: { name: n } })))
                }
              />
            ))}
          </tbody>
        </ScrollTable>
      )}
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault()
          void act(() =>
            host((h) =>
              h.connections.add({
                payload: { template, name: name === '' ? undefined : name, secret },
              }),
            ).then(() => setSecret('')),
          )
        }}
      >
        <h2>Add a connection</h2>
        <Field>
          <FieldLabel>Template</FieldLabel>
          <Select
            items={items}
            value={template}
            onValueChange={(v) => v !== null && setTemplate(v)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {items.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel>Connection name (optional)</FieldLabel>
          <Input value={name} onValueChange={setName} placeholder="defaults to the template name" />
        </Field>
        <Field>
          <FieldLabel>Secret</FieldLabel>
          <PasswordInput value={secret} onValueChange={setSecret} autoComplete="off">
            <PasswordInputControl />
            <PasswordInputToggle aria-label="Show secret" />
          </PasswordInput>
        </Field>
        <InlineError message={message} />
        <div>
          <Button type="submit" data-variant="solid">
            Add connection
          </Button>
        </div>
      </form>
      {replaceTarget === undefined ? null : (
        <form
          className="card form"
          onSubmit={(e) => {
            e.preventDefault()
            void act(() =>
              host((h) =>
                h.connections.replaceCredential({
                  params: { name: replaceTarget },
                  payload: { secret: replacement },
                }),
              ).then(() => setReplacement('')),
            )
          }}
        >
          <h2>Replace a credential</h2>
          <p className="muted">
            Keeps the name, destinations and Grants. The runs and shells of every agent with a Grant
            for it stop, and the next run uses the new secret.
          </p>
          <Field>
            <FieldLabel>Connection to replace</FieldLabel>
            <Select
              items={replaceItems}
              value={replaceTarget}
              onValueChange={(v) => v !== null && setReplaceName(v)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {replaceItems.map((i) => (
                  <SelectItem key={i.value} value={i.value}>
                    {i.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>New credential value</FieldLabel>
            <PasswordInput value={replacement} onValueChange={setReplacement} autoComplete="off">
              <PasswordInputControl />
              <PasswordInputToggle aria-label="Show new credential value" />
            </PasswordInput>
          </Field>
          <div>
            <Button type="submit" data-variant="solid">
              Replace credential
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}

export const GrantsPanel = ({
  grants,
  connections,
  agents = [],
  agent,
  selectAgent = () => {},
  refresh,
}: {
  grants?: readonly Grant[] | undefined
  connections?: readonly Connection[] | undefined
  agents?: readonly Agent[] | undefined
  /** 見ている Agent の名前。省くと Default Agent */
  agent?: string | undefined
  selectAgent?: ((name: string | undefined) => void) | undefined
  refresh: () => Promise<unknown>
}) => {
  const [connection, setConnection] = useState<string>()
  const [message, setMessage] = useState<string>()
  const act = (call: () => Promise<unknown>) =>
    call().then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  const granted = new Set((grants ?? []).map((g) => g.connection))
  const items = (connections ?? [])
    .filter((c) => !granted.has(c.name))
    .map((c) => ({ value: c.name, label: `${c.name} (${destinations(c).join(' ')})` }))
  const chosen =
    connection !== undefined && items.some((i) => i.value === connection)
      ? connection
      : items[0]?.value

  return (
    <section aria-label="Grants" className="stack">
      <PanelHead title="Grants">
        The connections an agent may use. A run or shell gets the credentials of the agent's Grants
        when it starts. Revoking a Grant stops the agent's running runs and shells; adding a Grant
        or turning a plugin on or off takes effect from the next run. Turning a Grant's plugin off
        stops offering its actions, but the agent can still use the credential.
      </PanelHead>
      <AgentSelect agents={agents} value={agent} onChange={selectAgent} />
      {grants === undefined ? (
        <Empty>Loading grants…</Empty>
      ) : grants.length === 0 ? (
        <Empty>No grants yet. The agent can use no connection.</Empty>
      ) : (
        <ScrollTable label="Grants list">
          <thead>
            <tr>
              <th scope="col">Connection</th>
              <th scope="col">Destinations</th>
              <th scope="col">Plugin</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <GrantRow
                key={g.connection}
                grant={g}
                setPluginEnabled={(n, enabled) =>
                  void act(() =>
                    host((h) =>
                      h.grants.setPluginEnabled({
                        params: { connection: n },
                        payload: { enabled, agent },
                      }),
                    ),
                  )
                }
                revoke={(n) =>
                  void act(() =>
                    host((h) => h.grants.remove({ params: { connection: n }, query: { agent } })),
                  )
                }
              />
            ))}
          </tbody>
        </ScrollTable>
      )}
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault()
          if (chosen !== undefined)
            void act(() => host((h) => h.grants.add({ payload: { connection: chosen, agent } })))
        }}
      >
        <h2>Grant a connection</h2>
        <Field>
          <FieldLabel>Connection</FieldLabel>
          <Select
            items={items}
            value={chosen ?? null}
            onValueChange={(v) => v !== null && setConnection(v)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {items.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <InlineError message={message} />
        <div>
          <Button type="submit" data-variant="solid" disabled={chosen === undefined}>
            Grant connection
          </Button>
        </div>
      </form>
    </section>
  )
}

export const ActionsPanel = ({
  actions,
  error,
  agents = [],
  agent,
  selectAgent = () => {},
}: {
  actions?: readonly Action[] | undefined
  error?: string | undefined
  agents?: readonly Agent[] | undefined
  /** 見ている Agent の名前。省くと Default Agent */
  agent?: string | undefined
  selectAgent?: ((name: string | undefined) => void) | undefined
}) => (
  <section aria-label="Actions" className="stack">
    <PanelHead title="Actions">
      What an agent can call: kurumi and the enabled plugins of its Grants.
    </PanelHead>
    <AgentSelect agents={agents} value={agent} onChange={selectAgent} />
    <InlineError message={error} />
    {actions === undefined ? (
      error ? null : (
        <Empty>Loading actions…</Empty>
      )
    ) : (
      <ScrollTable label="Actions list">
        <thead>
          <tr>
            <th scope="col">Plugin</th>
            <th scope="col">Action</th>
            <th scope="col">Access</th>
            <th scope="col">Description</th>
          </tr>
        </thead>
        <tbody>
          {actions.map((a) => (
            <tr key={`${a.plugin}.${a.action}`}>
              <td className="mono">{a.plugin}</td>
              <td className="mono">{a.action}</td>
              <td className="mono">{a.access}</td>
              <td>{a.description}</td>
            </tr>
          ))}
        </tbody>
      </ScrollTable>
    )}
  </section>
)

const EventsTable = ({ run }: { run: Run }) =>
  run.events.length === 0 ? (
    <Empty>No Credential Gateway events yet.</Empty>
  ) : (
    <ScrollTable label={`Credential Gateway events of run ${run.id}`}>
      <thead>
        <tr>
          <th scope="col">Kind</th>
          <th scope="col">Connection</th>
          <th scope="col">Host:port</th>
          <th scope="col">Request</th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {run.events.map((e, i) => (
          <tr key={i}>
            <td>
              <span className="badge" data-event={e.kind}>
                {e.kind}
              </span>
            </td>
            <td className="mono">{'connection' in e ? e.connection : ''}</td>
            <td className="mono">{e.host ? `${e.host}:${e.port}` : ''}</td>
            <td className="mono">{'method' in e ? `${e.method} ${e.path}` : ''}</td>
            <td className="mono">
              {e.kind === 'refused'
                ? [e.status, e.reason].filter(Boolean).join(' ')
                : e.kind === 'tunneled'
                  ? ''
                  : (e.status ?? '')}
            </td>
          </tr>
        ))}
      </tbody>
    </ScrollTable>
  )

const callState = (call: ToolCall, run: Run) =>
  call.result === undefined
    ? run.status._tag === 'running'
      ? 'running'
      : 'no result'
    : call.result.isError
      ? 'failed'
      : 'succeeded'

const ToolCalls = ({ run }: { run: Run }) =>
  run.toolCalls.length === 0 ? (
    <Empty>No tool calls yet.</Empty>
  ) : (
    <ol className="stack tool-calls">
      {run.toolCalls.map((call) => {
        const state = callState(call, run)
        return (
          <li key={call.id}>
            <Collapsible>
              <CollapsibleTrigger>
                <span className="run-head">
                  <span className="mono">{call.name}</span>
                  <span className="badge" data-state={state}>
                    {state}
                  </span>
                  <span className="run-summary mono muted">
                    {Object.values(call.input)[0]?.replaceAll(/\s+/g, ' ')}
                  </span>
                  <span className="muted">
                    <Time ms={call.startedAt} />
                  </span>
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="stack">
                  <dl className="stack">
                    {Object.entries(call.input).map(([key, value]) => (
                      <div key={key}>
                        <dt className="mono muted">{key}</dt>
                        <dd>
                          <pre>{value}</pre>
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {call.result ? (
                    <pre className={call.result.isError ? 'error' : undefined}>
                      {call.result.output}
                    </pre>
                  ) : null}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </li>
        )
      })}
    </ol>
  )

const StopRun = ({ id }: { id: string }) => {
  const [message, setMessage] = useState<string>()
  return (
    <div>
      <Button
        aria-label={`Stop ${id}`}
        onClick={() =>
          void host((h) => h.runs.cancel({ params: { id } })).then(
            () => setMessage(undefined),
            (e: Error) => setMessage(e.message),
          )
        }
      >
        Stop run
      </Button>
      <InlineError message={message} />
    </div>
  )
}

const RunItem = ({ run, focused = false }: { run: Run; focused?: boolean }) => {
  const navigate = useContext(Navigate)
  const elementId = `run-${run.id}`
  useEffect(() => {
    if (focused) document.getElementById(elementId)?.scrollIntoView()
  }, [focused, elementId])
  return (
    <Collapsible
      id={elementId}
      className="card run"
      defaultOpen={run.status._tag === 'running' || focused}
    >
      <CollapsibleTrigger>
        <span className="run-head">
          <StatusBadge status={run.status._tag} />
          <span className="mono muted">{run.id}</span>
          <span className="run-summary">
            {run.replies.at(-1)?.text.replaceAll(/\s+/g, ' ') ??
              (run.status._tag === 'running' ? 'Waiting for a reply' : 'No reply')}
          </span>
          <span className="muted">
            <Time ms={run.startedAt} />
          </span>
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="stack">
          <dl className="facts">
            <div>
              <dt>Session</dt>
              <dd className="mono">{run.sessionId}</dd>
            </div>
            {run.occurrence ? (
              <div>
                <dt>Occurrence</dt>
                <dd>
                  <span className="mono">{run.occurrence.id}</span> of schedule{' '}
                  <span className="mono">{run.occurrence.scheduleId}</span>{' '}
                  <Button
                    aria-label={`Show schedule ${run.occurrence.scheduleId}`}
                    onClick={() => navigate.schedule(run.occurrence!.scheduleId)}
                  >
                    Show schedule
                  </Button>
                </dd>
              </div>
            ) : null}
            <div>
              <dt>Started</dt>
              <dd>
                <Time ms={run.startedAt} />
              </dd>
            </div>
            {run.finishedAt ? (
              <div>
                <dt>Finished</dt>
                <dd>
                  <Time ms={run.finishedAt} />
                </dd>
              </div>
            ) : null}
          </dl>
          {run.status._tag === 'running' ? <StopRun id={run.id} /> : null}
          <div>
            <h3>Replies</h3>
            {run.replies.length === 0 ? (
              <Empty>No replies yet.</Empty>
            ) : (
              <div className="stack">
                {run.replies.map((r) => (
                  <ReplyView key={r.id} reply={r} />
                ))}
              </div>
            )}
          </div>
          {run.remarks.length === 0 ? null : (
            <section aria-labelledby={`${elementId}-remarks`}>
              <h3 id={`${elementId}-remarks`}>Remarks</h3>
              <div className="stack">
                {run.remarks.map((r) => (
                  <RemarkView key={r.id} remark={r} />
                ))}
              </div>
            </section>
          )}
          {run.results.length === 0 ? null : (
            <section aria-labelledby={`${elementId}-results`}>
              <h3 id={`${elementId}-results`}>Results that answer no request</h3>
              <p className="muted">
                Claude Code ended these turns without answering a request: turns it started on its
                own, such as after a background task, and empty results when it failed to start or
                stopped abnormally.
              </p>
              <div className="stack">
                {run.results.map((r, i) => (
                  <div key={i} className="stack">
                    <p>
                      <span className="badge" data-state={r.ok ? 'succeeded' : 'failed'}>
                        {r.ok ? 'Result' : `Result failed: ${r.error ?? 'unknown'}`}
                      </span>{' '}
                      <span className="muted">
                        <Time ms={r.createdAt} />
                      </span>
                    </p>
                    <pre className={r.ok ? undefined : 'error'}>{r.text}</pre>
                  </div>
                ))}
              </div>
            </section>
          )}
          {run.status._tag === 'failed' ? (
            <div>
              <h3>Failure reason</h3>
              <pre className="error">{run.status.reason}</pre>
            </div>
          ) : null}
          {run.status._tag === 'interrupted' ? (
            <p>
              {run.status.by === 'host'
                ? 'Interrupted because the Host stopped.'
                : 'Interrupted by the user.'}
            </p>
          ) : null}
          <div>
            <h3>Tool calls</h3>
            <p className="muted">
              Recorded from the messages the Claude Agent SDK received from the agent. The agent can
              shape them, so they are not an audit record. Kurumi keeps the latest{' '}
              {toolCallLimits.callsPerRun} tool calls of a Run and cuts each input and output at{' '}
              {toolCallLimits.charactersPerText} characters.
            </p>
            <ToolCalls run={run} />
          </div>
          <div>
            <h3>Credential Gateway events</h3>
            <p className="muted">
              These are the HTTP requests the Credential Gateway observed. They do not show which
              Action ran, or whether it took effect at the external service.
            </p>
            <EventsTable run={run} />
          </div>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}

const newSession = 'new'

const SendMessage = ({
  sessions = [],
  agents = [],
  sessionId: fixed,
  refresh,
}: {
  sessions?: readonly Session[]
  agents?: readonly Agent[]
  sessionId?: string
  refresh: () => Promise<unknown>
}) => {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState(newSession)
  // 選ばなければ送らず、Default Agent は Host が決める
  const [pickedAgent, setPickedAgent] = useState<string>()
  const sessionId = fixed ?? picked
  const sessionItems = [
    { value: newSession, label: 'New session' },
    ...sessions.map((s) => ({
      value: s.id,
      label: `${s.id}${s.runningRunId ? ` (run ${s.runningRunId} running)` : ''}`,
    })),
  ]
  const [message, setMessage] = useState<string>()
  const [sending, setSending] = useState(false)

  return (
    <form
      className="card form"
      onSubmit={(e) => {
        e.preventDefault()
        setSending(true)
        void host((h) =>
          h.messages.send({
            payload: {
              text,
              sessionId: sessionId === newSession ? undefined : sessionId,
              agent: sessionId === newSession ? pickedAgent : undefined,
            },
          }),
        )
          .then(
            () => (setMessage(undefined), setText(''), refresh()),
            (err: Error) => setMessage(err.message),
          )
          .finally(() => setSending(false))
      }}
    >
      <h2>Send a message</h2>
      <Field>
        <FieldLabel>Message</FieldLabel>
        <Textarea rows={3} value={text} onValueChange={setText} />
      </Field>
      {fixed === undefined ? (
        <Field>
          <FieldLabel>Session</FieldLabel>
          <Select
            items={sessionItems}
            value={sessionId}
            onValueChange={(v) => v !== null && setPicked(v)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sessionItems.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      ) : null}
      {sessionId === newSession ? (
        <AgentSelect agents={agents} value={pickedAgent} onChange={setPickedAgent} />
      ) : null}
      <InlineError message={message} />
      <div>
        <Button type="submit" data-variant="solid" disabled={sending}>
          Send message
        </Button>
      </div>
    </form>
  )
}

export const RunsPanel = ({
  runs,
  sessions,
  agents,
  focus,
  refresh,
}: {
  runs?: readonly Run[] | undefined
  sessions: readonly Session[]
  agents?: readonly Agent[] | undefined
  focus?: string | undefined
  refresh: () => Promise<unknown>
}) => (
  <section aria-label="Runs" className="stack">
    <PanelHead title="Runs">
      A run hands the waiting messages of a session, or the prompt of a schedule&apos;s occurrence,
      to the agent and records its replies.
    </PanelHead>
    <SendMessage sessions={sessions} agents={agents ?? []} refresh={refresh} />
    <h2>History</h2>
    {runs === undefined ? (
      <Empty>Loading runs…</Empty>
    ) : runs.length === 0 ? (
      <Empty>No runs yet. Send a message above.</Empty>
    ) : (
      runs.map((r) => <RunItem key={r.id} run={r} focused={r.id === focus} />)
    )}
  </section>
)

const SessionView = ({
  detail: { session: s, messages, runs, staleSandbox },
  removed,
  refresh,
}: {
  detail: SessionDetail
  removed: () => void
  refresh: () => Promise<unknown>
}) => {
  const [message, setMessage] = useState<string>()
  const remove = () =>
    void host((h) => h.sessions.remove({ params: { id: s.id } })).then(removed, (e: Error) =>
      setMessage(e.message),
    )
  return (
    <div className="stack">
      <h2>
        Session <span className="mono">{s.id}</span>
      </h2>
      <dl className="facts">
        <div>
          <dt>Agent</dt>
          <dd className="mono">{s.agent}</dd>
        </div>
        <div>
          <dt>Running run</dt>
          <dd className="mono">{s.runningRunId ?? '—'}</dd>
        </div>
        <div>
          <dt>Old agent sandbox</dt>
          <dd>{staleSandbox ? 'Not confirmed gone' : 'None'}</dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>
            <Time ms={s.createdAt} />
          </dd>
        </div>
      </dl>
      <div className="buttons">
        <AlertDialog
          onOpenChange={(open, details) => {
            if (!open && details.returnValue === 'confirm') remove()
          }}
        >
          <AlertDialogTrigger aria-label={`Remove session ${s.id}`}>
            Remove session
          </AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <div data-slot="stack">
              <AlertDialogTitle>Remove session {s.id}?</AlertDialogTitle>
              <AlertDialogDescription>
                Its conversation transcript, session workspace and run records are deleted. The
                agent home and the workspace stay.
              </AlertDialogDescription>
            </div>
            <div data-slot="row">
              <AlertDialogClose>Keep session {s.id}</AlertDialogClose>
              <AlertDialogClose
                data-variant="destructive"
                value="confirm"
                data-agent-confirm={`Deletes session ${s.id} with its transcript and run records`}
              >
                Yes, delete session {s.id}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      <InlineError message={message} />
      <h3>Conversation</h3>
      <Conversation messages={messages} />
      <SendMessage sessionId={s.id} refresh={refresh} />
      <h3>Runs</h3>
      {runs.length === 0 ? (
        <Empty>No runs in this session yet.</Empty>
      ) : (
        runs.map((r) => <RunItem key={r.id} run={r} />)
      )}
    </div>
  )
}

export const SessionsPanel = ({
  sessions,
  agents = [],
  agentFilter,
  filterAgent = () => {},
  detail,
  select,
  refresh,
}: {
  sessions?: readonly Session[] | undefined
  agents?: readonly Agent[] | undefined
  /** 絞り込む Agent の名前。省くと全部 */
  agentFilter?: string | undefined
  filterAgent?: ((name: string | undefined) => void) | undefined
  detail?: SessionDetail | undefined
  select: (id: string | undefined) => void
  refresh: () => Promise<unknown>
}) => (
  <section aria-label="Sessions" className="stack">
    <PanelHead title="Sessions">
      A session is one conversation with one agent, and it stays with that agent. Sessions of the
      same agent read and write the same files in ~/workspace, and each session has its own files in
      ~/session.
    </PanelHead>
    <AgentSelect agents={agents} value={agentFilter} onChange={filterAgent} all="All agents" />
    {sessions === undefined ? (
      <Empty>Loading sessions…</Empty>
    ) : sessions.length === 0 ? (
      <Empty>No sessions yet. Send a message to make one.</Empty>
    ) : (
      <ScrollTable label="Sessions list">
        <thead>
          <tr>
            <th scope="col">ID</th>
            <th scope="col">Agent</th>
            <th scope="col">Created</th>
            <th scope="col">Running run</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((s) => (
            <tr key={s.id}>
              <td className="mono">{s.id}</td>
              <td className="mono">{s.agent}</td>
              <td>
                <Time ms={s.createdAt} />
              </td>
              <td className="mono">{s.runningRunId ?? '—'}</td>
              <td className="actions">
                <Button aria-label={`Show ${s.id}`} onClick={() => select(s.id)}>
                  Show
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </ScrollTable>
    )}
    {detail ? (
      <SessionView
        key={detail.session.id}
        detail={detail}
        removed={() => (select(undefined), void refresh())}
        refresh={refresh}
      />
    ) : null}
  </section>
)

type ScheduleForm = {
  readonly name: string
  readonly prompt: string
  readonly kind: 'cron' | 'once' | 'every'
  readonly expression: string
  readonly at: string
  readonly step: string
  readonly unit: 'days' | 'weeks'
  readonly time: string
  readonly anchor: string
  readonly weekdays: string
  readonly timeZone: string
  readonly maxLateness: string
}

const emptyForm: ScheduleForm = {
  name: '',
  prompt: '',
  kind: 'cron',
  expression: '0 9 * * *',
  at: '',
  step: '1',
  unit: 'weeks',
  time: '09:00',
  anchor: '',
  weekdays: '',
  timeZone: '',
  maxLateness: '',
}

const ruleForm = (r: ScheduleRule): Partial<ScheduleForm> =>
  r.kind === 'once'
    ? { kind: 'once', at: r.at }
    : r.kind === 'cron'
      ? { kind: 'cron', expression: r.expression, timeZone: r.timeZone }
      : {
          kind: 'every',
          step: String('days' in r.every ? r.every.days : r.every.weeks),
          unit: 'days' in r.every ? 'days' : 'weeks',
          time: r.at,
          anchor: r.anchor,
          weekdays: r.weekdays?.join(',') ?? '',
          timeZone: r.timeZone,
        }

const formOf = (s: Schedule): ScheduleForm => ({
  ...emptyForm,
  name: s.name,
  prompt: s.prompt,
  maxLateness: String(s.maxLatenessMs / 60_000),
  ...ruleForm(s.rule),
})

const ruleOf = (f: ScheduleForm): ScheduleRuleInput => {
  const timeZone = f.timeZone.trim() === '' ? undefined : f.timeZone.trim()
  if (f.kind === 'once') return { kind: 'once', at: f.at.trim() }
  if (f.kind === 'cron') return { kind: 'cron', expression: f.expression, timeZone }
  const step = Number(f.step)
  return {
    kind: 'every',
    every: f.unit === 'days' ? { days: step } : { weeks: step },
    at: f.time.trim(),
    anchor: f.anchor.trim(),
    weekdays: f.weekdays.trim() === '' ? undefined : f.weekdays.split(',').map(Number),
    timeZone,
  }
}

const ruleKinds: { value: ScheduleForm['kind']; label: string }[] = [
  { value: 'cron', label: 'Cron expression' },
  { value: 'once', label: 'Once' },
  { value: 'every', label: 'Every N days or weeks' },
]

const stepUnits: { value: ScheduleForm['unit']; label: string }[] = [
  { value: 'days', label: 'days' },
  { value: 'weeks', label: 'weeks' },
]

const ScheduleFields = ({
  form,
  set,
}: {
  form: ScheduleForm
  set: (change: Partial<ScheduleForm>) => void
}) => (
  <>
    <Field>
      <FieldLabel>Name</FieldLabel>
      <Input value={form.name} onValueChange={(name) => set({ name })} />
    </Field>
    <Field>
      <FieldLabel>Prompt</FieldLabel>
      <Textarea rows={3} value={form.prompt} onValueChange={(prompt) => set({ prompt })} />
    </Field>
    <Field>
      <FieldLabel>Rule</FieldLabel>
      <Select
        items={ruleKinds}
        value={form.kind}
        onValueChange={(kind) => kind !== null && set({ kind })}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ruleKinds.map((i) => (
            <SelectItem key={i.value} value={i.value}>
              {i.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
    {form.kind === 'cron' ? (
      <Field>
        <FieldLabel>Cron expression</FieldLabel>
        <Input value={form.expression} onValueChange={(expression) => set({ expression })} />
      </Field>
    ) : null}
    {form.kind === 'once' ? (
      <Field>
        <FieldLabel>Time (ISO with an offset)</FieldLabel>
        <Input
          value={form.at}
          onValueChange={(at) => set({ at })}
          placeholder="2026-12-05T09:00:00+09:00"
        />
      </Field>
    ) : null}
    {form.kind === 'every' ? (
      <>
        <Field>
          <FieldLabel>Every N</FieldLabel>
          <Input value={form.step} onValueChange={(step) => set({ step })} />
        </Field>
        <Field>
          <FieldLabel>Unit</FieldLabel>
          <Select
            items={stepUnits}
            value={form.unit}
            onValueChange={(unit) => unit !== null && set({ unit })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {stepUnits.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel>Time of day (HH:MM)</FieldLabel>
          <Input value={form.time} onValueChange={(time) => set({ time })} />
        </Field>
        <Field>
          <FieldLabel>First day (YYYY-MM-DD)</FieldLabel>
          <Input value={form.anchor} onValueChange={(anchor) => set({ anchor })} />
        </Field>
        <Field>
          <FieldLabel>Weekdays (optional, 0 is Sunday: 1,3)</FieldLabel>
          <Input value={form.weekdays} onValueChange={(weekdays) => set({ weekdays })} />
        </Field>
      </>
    ) : null}
    {form.kind === 'once' ? null : (
      <Field>
        <FieldLabel>Time zone (optional)</FieldLabel>
        <Input
          value={form.timeZone}
          onValueChange={(timeZone) => set({ timeZone })}
          placeholder="defaults to the Host time zone"
        />
      </Field>
    )}
    <Field>
      <FieldLabel>Maximum lateness in minutes (optional)</FieldLabel>
      <Input
        value={form.maxLateness}
        onValueChange={(maxLateness) => set({ maxLateness })}
        placeholder="1440 for once, 60 otherwise"
      />
    </Field>
  </>
)

const ScheduleFormCard = ({
  title,
  submitLabel,
  initial,
  submit,
  children,
}: {
  title: string
  submitLabel: string
  initial: ScheduleForm
  submit: (form: ScheduleForm) => Promise<unknown>
  children?: ReactNode
}) => {
  const [form, setForm] = useState(initial)
  const [message, setMessage] = useState<string>()
  return (
    <form
      className="card form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit(form).then(
          () => setMessage(undefined),
          (err: Error) => setMessage(err.message),
        )
      }}
    >
      <h2>{title}</h2>
      {children}
      <ScheduleFields form={form} set={(change) => setForm((f) => ({ ...f, ...change }))} />
      <InlineError message={message} />
      <div>
        <Button type="submit" data-variant="solid">
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}

const scheduleBadge = (status: Schedule['status']) => (
  <span className="badge" data-state={status}>
    {status}
  </span>
)

const nextText = (s: Schedule) =>
  s.next[0] === undefined ? '—' : formatScheduleTime(s.rule, s.next[0])

const ScheduleRow = ({
  schedule: s,
  show,
  remove,
  act,
}: {
  schedule: Schedule
  show: (id: string) => void
  remove: (id: string) => Promise<unknown>
  act: (call: () => Promise<unknown>) => void
}) => (
  <tr>
    <td>{s.name}</td>
    <td className="mono">{s.agent}</td>
    <td className="mono">{describeRule(s.rule)}</td>
    <td>{scheduleBadge(s.status)}</td>
    <td className="mono">{nextText(s)}</td>
    <td className="actions">
      <Button aria-label={`Show ${s.name}`} onClick={() => show(s.id)}>
        Show
      </Button>
      {s.status === 'ended' ? null : s.status === 'paused' ? (
        <Button
          aria-label={`Resume ${s.name}`}
          onClick={() => act(() => host((h) => h.schedules.resume({ params: { id: s.id } })))}
        >
          Resume
        </Button>
      ) : (
        <Button
          aria-label={`Pause ${s.name}`}
          onClick={() => act(() => host((h) => h.schedules.pause({ params: { id: s.id } })))}
        >
          Pause
        </Button>
      )}
      <AlertDialog
        onOpenChange={(open, details) => {
          if (!open && details.returnValue === 'confirm') act(() => remove(s.id))
        }}
      >
        <AlertDialogTrigger aria-label={`Remove ${s.name}`}>Remove</AlertDialogTrigger>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          <div data-slot="stack">
            <AlertDialogTitle>Remove schedule {s.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its occurrence records are deleted. The runs and sessions it started stay.
            </AlertDialogDescription>
          </div>
          <div data-slot="row">
            <AlertDialogClose>Keep {s.name}</AlertDialogClose>
            <AlertDialogClose
              data-variant="destructive"
              value="confirm"
              data-agent-confirm={`Deletes the ${s.name} schedule with its occurrence records`}
            >
              Yes, delete {s.name}
            </AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </td>
  </tr>
)

const outcomeLabel = (o: Occurrence) =>
  o.outcome._tag === 'skipped'
    ? {
        late: 'Skipped: too late',
        previousRunning: 'Skipped: the previous run was still running',
      }[o.outcome.reason]
    : o.outcome.run === undefined
      ? 'Started; its session was removed'
      : null

const OccurrenceRow = ({
  schedule: s,
  occurrence: o,
}: {
  schedule: Schedule
  occurrence: Occurrence
}) => {
  const navigate = useContext(Navigate)
  const run = o.outcome._tag === 'started' ? o.outcome.run : undefined
  const label = outcomeLabel(o)
  return (
    <tr>
      <td className="mono">{formatScheduleTime(s.rule, o.scheduledAt)}</td>
      <td>
        <Time ms={o.recordedAt} />
      </td>
      <td>
        {run ? <StatusBadge status={run.status._tag} /> : null}
        {label ? <span className={run ? undefined : 'badge'}>{label}</span> : null}
      </td>
      <td className="mono">{run?.id ?? '—'}</td>
      <td className="actions">
        {run ? (
          <>
            <Button aria-label={`Show run ${run.id}`} onClick={() => navigate.run(run.id)}>
              Show run
            </Button>
            <Button
              aria-label={`Show session ${run.sessionId}`}
              onClick={() => navigate.session(run.sessionId)}
            >
              Show session
            </Button>
          </>
        ) : null}
      </td>
    </tr>
  )
}

const ScheduleView = ({
  detail: { schedule: s, occurrences },
  refresh,
}: {
  detail: ScheduleDetail
  refresh: () => Promise<unknown>
}) => (
  <div className="stack">
    <h2>
      Schedule <span className="mono">{s.name}</span>
    </h2>
    <dl className="facts">
      <div>
        <dt>ID</dt>
        <dd className="mono">{s.id}</dd>
      </div>
      <div>
        <dt>Agent</dt>
        <dd className="mono">{s.agent}</dd>
      </div>
      <div>
        <dt>Status</dt>
        <dd>{scheduleBadge(s.status)}</dd>
      </div>
      <div>
        <dt>Rule</dt>
        <dd className="mono">{describeRule(s.rule)}</dd>
      </div>
      <div>
        <dt>Maximum lateness</dt>
        <dd>{s.maxLatenessMs / 60_000} minutes</dd>
      </div>
      <div>
        <dt>Next</dt>
        <dd className="mono">
          {s.next.length === 0 ? '—' : s.next.map((t) => formatScheduleTime(s.rule, t)).join(' ')}
        </dd>
      </div>
      <div>
        <dt>Created</dt>
        <dd>
          <Time ms={s.createdAt} />
        </dd>
      </div>
    </dl>
    <div>
      <h3>Prompt</h3>
      <pre>{s.prompt}</pre>
    </div>
    <div>
      <h3>Occurrences</h3>
      {occurrences.length === 0 ? (
        <Empty>
          No occurrence yet. A scheduled time that comes while the Host runs is recorded here.
        </Empty>
      ) : (
        <ScrollTable label="Occurrences list">
          <thead>
            <tr>
              <th scope="col">Scheduled</th>
              <th scope="col">Recorded</th>
              <th scope="col">Outcome</th>
              <th scope="col">Run</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {occurrences.map((o) => (
              <OccurrenceRow key={o.id} schedule={s} occurrence={o} />
            ))}
          </tbody>
        </ScrollTable>
      )}
    </div>
    <ScheduleFormCard
      key={s.updatedAt}
      title="Edit the schedule"
      submitLabel="Save changes"
      initial={formOf(s)}
      submit={(f) =>
        host((h) =>
          h.schedules.set({
            params: { id: s.id },
            payload: {
              name: f.name,
              prompt: f.prompt,
              rule:
                JSON.stringify(ruleOf(f)) === JSON.stringify(ruleOf(formOf(s)))
                  ? undefined
                  : ruleOf(f),
              maxLatenessMs:
                f.maxLateness.trim() === '' ? undefined : Number(f.maxLateness) * 60_000,
            },
          }),
        ).then(refresh)
      }
    />
  </div>
)

export const SchedulesPanel = ({
  schedules,
  agents = [],
  agentFilter,
  filterAgent = () => {},
  detail,
  select,
  refresh,
}: {
  schedules?: readonly Schedule[] | undefined
  agents?: readonly Agent[] | undefined
  /** 絞り込む Agent の名前。省くと全部 */
  agentFilter?: string | undefined
  filterAgent?: ((name: string | undefined) => void) | undefined
  detail?: ScheduleDetail | undefined
  select: (id: string | undefined) => void
  refresh: () => Promise<unknown>
}) => {
  const [message, setMessage] = useState<string>()
  const [added, setAdded] = useState(0)
  // 選ばなければ送らず、Default Agent は Host が決める。Schedule の Agent は登録のときだけ決められる
  const [pickedAgent, setPickedAgent] = useState<string>()
  const act = (call: () => Promise<unknown>) =>
    void call().then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  const remove = (id: string) =>
    host((h) => h.schedules.remove({ params: { id } })).then(() => {
      if (detail?.schedule.id === id) select(undefined)
    })

  return (
    <section aria-label="Schedules" className="stack">
      <PanelHead title="Schedules">
        A schedule is a rule for when to run the agent and a prompt to give it. At each scheduled
        time the Host records an occurrence and starts a run in a new session that handles only the
        prompt, or records why it skipped the time. A schedule belongs to the agent it is added to,
        and that never changes.
      </PanelHead>
      <AgentSelect agents={agents} value={agentFilter} onChange={filterAgent} all="All agents" />
      <InlineError message={message} />
      {schedules === undefined ? (
        <Empty>Loading schedules…</Empty>
      ) : schedules.length === 0 ? (
        <Empty>No schedules yet. Add one below.</Empty>
      ) : (
        <ScrollTable label="Schedules list">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Agent</th>
              <th scope="col">Rule</th>
              <th scope="col">Status</th>
              <th scope="col">Next</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {schedules.map((s) => (
              <ScheduleRow key={s.id} schedule={s} show={select} remove={remove} act={act} />
            ))}
          </tbody>
        </ScrollTable>
      )}
      {detail ? <ScheduleView key={detail.schedule.id} detail={detail} refresh={refresh} /> : null}
      <ScheduleFormCard
        key={added}
        title="Add a schedule"
        submitLabel="Add schedule"
        initial={emptyForm}
        submit={(f) =>
          host((h) =>
            h.schedules.add({
              payload: {
                name: f.name,
                prompt: f.prompt,
                rule: ruleOf(f),
                agent: pickedAgent,
                maxLatenessMs:
                  f.maxLateness.trim() === '' ? undefined : Number(f.maxLateness) * 60_000,
              },
            }),
          ).then(() => (setAdded((n) => n + 1), refresh()))
        }
      >
        <AgentSelect agents={agents} value={pickedAgent} onChange={setPickedAgent} />
      </ScheduleFormCard>
    </section>
  )
}
