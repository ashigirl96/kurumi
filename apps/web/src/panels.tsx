import {
  type Action,
  type Connection,
  type HostStatus,
  type Message,
  type MessageStatus,
  type Reply,
  type Run,
  type Session,
  type SessionDetail,
  type Template,
  type ToolCall,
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
import { type ReactNode, useState } from 'react'

import { absoluteTime, relativeTime } from './format.ts'
import { host } from './host.ts'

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

const messageState = {
  pending: 'running',
  delivered: 'running',
  answered: 'succeeded',
  unanswered: 'failed',
} as const

const messageLabel = (status: MessageStatus) =>
  Match.valueTags(status, {
    pending: (s) => (s.scheduled ? 'Waiting' : 'Waiting, no run is scheduled'),
    delivered: (s) => `Handed to run ${s.runId}`,
    answered: () => 'Answered',
    unanswered: () => 'No reply',
  })

const messageNote = (status: MessageStatus) =>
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
        answers {reply.messageIds.length} {reply.messageIds.length === 1 ? 'message' : 'messages'}
        {answeredTexts === undefined ? '' : `: ${answeredTexts.map(excerpt).join(', ')}`}{' '}
        <Time ms={reply.createdAt} />
      </span>
    </p>
    <pre className={reply.ok ? undefined : 'error'}>{reply.text}</pre>
  </div>
)

const Conversation = ({
  messages,
  replies,
}: {
  messages: readonly Message[]
  replies: readonly Reply[]
}) => {
  // 時計は戻りうるので、API の受け付けた順に並べる
  const position = new Map(messages.map((m, i) => [m.id, i]))
  const textOf = new Map(messages.map((m) => [m.id, m.text]))
  const lastAnswered = (r: Reply) =>
    Math.max(-1, ...r.messageIds.map((id) => position.get(id) ?? -1))
  const entries = [
    ...messages.flatMap((message, i) => [
      { message },
      ...replies.filter((r) => lastAnswered(r) === i).map((reply) => ({ reply })),
    ]),
    ...replies.filter((r) => lastAnswered(r) === -1).map((reply) => ({ reply })),
  ]
  return entries.length === 0 ? (
    <Empty>No messages in this session yet.</Empty>
  ) : (
    <ol className="stack conversation">
      {entries.map((e) => (
        <li key={'message' in e ? `message-${e.message.id}` : `reply-${e.reply.id}`}>
          {'message' in e ? (
            <div className="card stack">
              <p>
                <span className="badge" data-state={messageState[e.message.status._tag]}>
                  {messageLabel(e.message.status)}
                </span>{' '}
                <span className="muted">
                  Message <Time ms={e.message.receivedAt} />
                </span>
              </p>
              <pre>{e.message.text}</pre>
              {messageNote(e.message.status) ? (
                <p className="muted">{messageNote(e.message.status)}</p>
              ) : null}
            </div>
          ) : (
            <ReplyView
              reply={e.reply}
              answeredTexts={e.reply.messageIds.flatMap((id) => textOf.get(id) ?? [])}
            />
          )}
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

const ConnectionRow = ({
  connection,
  setEnabled,
  remove,
}: {
  connection: Connection
  setEnabled: (name: string, enabled: boolean) => void
  remove: (name: string) => void
}) => (
  <tr>
    <td>
      <Switch
        aria-label={`Enable ${connection.name}`}
        checked={connection.enabled}
        onCheckedChange={(next) => setEnabled(connection.name, next)}
      >
        <SwitchThumb />
      </Switch>
    </td>
    <td className="mono">{connection.name}</td>
    <td className="mono">{destinations(connection).join(' ')}</td>
    <td className="mono">{connection.plugin ?? '—'}</td>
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
              Its stored secret is deleted, and no Run can use it.
            </AlertDialogDescription>
          </div>
          <div data-slot="row">
            <AlertDialogClose>Keep {connection.name}</AlertDialogClose>
            <AlertDialogClose
              data-variant="destructive"
              value="confirm"
              data-agent-confirm={`Deletes the ${connection.name} connection and its stored secret`}
            >
              Yes, delete {connection.name}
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
  const [message, setMessage] = useState<string>()
  const act = (call: () => Promise<unknown>) =>
    call().then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  const items = templates.map((t) => ({
    value: t.name,
    label: `${t.name} (${destinations(t).join(' ')})`,
  }))

  return (
    <section aria-label="Connections" className="stack">
      <PanelHead title="Connections">
        Secrets the Credential Gateway attaches to requests for their destinations. Every run uses
        the enabled connections.
      </PanelHead>
      {connections === undefined ? (
        <Empty>Loading connections…</Empty>
      ) : connections.length === 0 ? (
        <Empty>No connections yet. Add one below.</Empty>
      ) : (
        <ScrollTable label="Connections list">
          <thead>
            <tr>
              <th scope="col">Enabled</th>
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
                setEnabled={(n, enabled) =>
                  void act(() =>
                    host((h) =>
                      h.connections.setEnabled({ params: { name: n }, payload: { enabled } }),
                    ),
                  )
                }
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
    </section>
  )
}

export const ActionsPanel = ({
  actions,
  error,
}: {
  actions?: readonly Action[] | undefined
  error?: string | undefined
}) => (
  <section aria-label="Actions" className="stack">
    <PanelHead title="Actions">What each plugin lets an agent do.</PanelHead>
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

const RunItem = ({ run }: { run: Run }) => (
  <Collapsible className="card run" defaultOpen={run.status._tag === 'running'}>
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

const newSession = 'new'

const SendMessage = ({
  sessions = [],
  sessionId: fixed,
  refresh,
}: {
  sessions?: readonly Session[]
  sessionId?: string
  refresh: () => Promise<unknown>
}) => {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState(newSession)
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
            payload: { text, sessionId: sessionId === newSession ? undefined : sessionId },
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
  refresh,
}: {
  runs?: readonly Run[] | undefined
  sessions: readonly Session[]
  refresh: () => Promise<unknown>
}) => (
  <section aria-label="Runs" className="stack">
    <PanelHead title="Runs">
      A run hands the waiting messages of a session to the agent and records its replies.
    </PanelHead>
    <SendMessage sessions={sessions} refresh={refresh} />
    <h2>History</h2>
    {runs === undefined ? (
      <Empty>Loading runs…</Empty>
    ) : runs.length === 0 ? (
      <Empty>No runs yet. Send a message above.</Empty>
    ) : (
      runs.map((r) => <RunItem key={r.id} run={r} />)
    )}
  </section>
)

const SessionView = ({
  detail: { session: s, messages, replies, runs, staleSandbox },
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
                Its conversation transcript and run records are deleted. The files in /work stay.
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
      <h3>Messages and replies</h3>
      <Conversation messages={messages} replies={replies} />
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
  detail,
  select,
  refresh,
}: {
  sessions?: readonly Session[] | undefined
  detail?: SessionDetail | undefined
  select: (id: string | undefined) => void
  refresh: () => Promise<unknown>
}) => (
  <section aria-label="Sessions" className="stack">
    <PanelHead title="Sessions">
      A session is one conversation with the agent. Every session reads and writes the same files in
      /work.
    </PanelHead>
    {sessions === undefined ? (
      <Empty>Loading sessions…</Empty>
    ) : sessions.length === 0 ? (
      <Empty>No sessions yet. Send a message to make one.</Empty>
    ) : (
      <ScrollTable label="Sessions list">
        <thead>
          <tr>
            <th scope="col">ID</th>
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
