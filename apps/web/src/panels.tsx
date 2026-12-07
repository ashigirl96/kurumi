import {
  type Action,
  type Connection,
  type HostStatus,
  type Run,
  type Template,
  type ToolCall,
  toolCallLimits,
  type Workspace,
  type WorkspaceDetail,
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
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '@ui-sdk/react/password-input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { Textarea } from '@ui-sdk/react/textarea'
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
      </dl>
    ) : error ? null : (
      <Empty>Connecting to the Host…</Empty>
    )}
  </section>
)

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
              Its stored secret is deleted. Runs that name it will fail to start.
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

const DeniedHostRow = ({
  name,
  replace,
  remove,
}: {
  name: string
  replace: (host: string) => Promise<unknown>
  remove: () => void
}) => {
  const [draft, setDraft] = useState<string>()
  const [message, setMessage] = useState<string>()
  const close = () => (setDraft(undefined), setMessage(undefined))
  if (draft === undefined)
    return (
      <li>
        <span className="mono">{name}</span>
        <span className="row-actions">
          <Button type="button" aria-label={`Edit ${name}`} onClick={() => setDraft(name)}>
            Edit
          </Button>
          <Button
            type="button"
            data-variant="destructive"
            aria-label={`Remove ${name}`}
            onClick={remove}
          >
            Remove
          </Button>
        </span>
      </li>
    )
  return (
    <li>
      <form
        className="row-form"
        onSubmit={(e) => {
          e.preventDefault()
          void replace(draft).then(close, (err: Error) => setMessage(err.message))
        }}
        onKeyDown={(e) => e.key === 'Escape' && close()}
      >
        <Input
          aria-label={`New name for ${name}`}
          value={draft}
          onValueChange={setDraft}
          autoFocus
        />
        <span className="row-actions">
          <Button type="submit" data-variant="solid" aria-label={`Save ${name}`}>
            Save
          </Button>
          <Button type="button" aria-label={`Cancel ${name}`} onClick={close}>
            Cancel
          </Button>
        </span>
        <InlineError message={message} />
      </form>
    </li>
  )
}

export const DeniedHostsPanel = ({
  hosts,
  file,
  error,
  refresh,
}: {
  hosts?: readonly string[] | undefined
  file?: string | undefined
  error?: string | undefined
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
    <section aria-label="Denied Hosts" className="stack">
      <PanelHead title="Denied Hosts">
        Runs can&apos;t reach these hosts, not even through a connection. Changes apply from the
        next run.
      </PanelHead>
      <form
        className="add-row"
        onSubmit={(e) => {
          e.preventDefault()
          void act(() =>
            host((c) => c.deniedHosts.add({ payload: { host: name } })).then(() => setName('')),
          )
        }}
      >
        <Field>
          <FieldLabel>Host name or IP address</FieldLabel>
          <Input value={name} onValueChange={setName} placeholder="internal.example.com" />
        </Field>
        <Button type="submit" data-variant="solid">
          Add denied host
        </Button>
      </form>
      <InlineError message={message} />
      {error !== undefined ? (
        <InlineError message={error} />
      ) : hosts === undefined ? (
        <Empty>Loading denied hosts…</Empty>
      ) : hosts.length === 0 ? (
        <Empty>No denied hosts yet. Runs can reach any public host.</Empty>
      ) : (
        <ul aria-label="Denied hosts list" className="rows">
          {hosts.map((h) => (
            <DeniedHostRow
              key={h}
              name={h}
              replace={(next) =>
                host((c) =>
                  c.deniedHosts.replace({ params: { host: h }, payload: { host: next } }),
                ).then(refresh)
              }
              remove={() =>
                void act(() => host((c) => c.deniedHosts.remove({ params: { host: h } })))
              }
            />
          ))}
        </ul>
      )}
      {file ? (
        <p className="muted">
          Kept in <span className="mono">{file}</span>, one name per line. You can edit it by hand;
          lines starting with # are comments.
        </p>
      ) : null}
    </section>
  )
}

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
        Secrets the Credential Gateway attaches to requests for their destinations. A run uses only
        the connections you pick for it.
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
                  <span className="run-prompt mono muted">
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
        <span className="run-prompt">{run.prompt}</span>
        <span className="muted">
          <Time ms={run.startedAt} />
        </span>
      </span>
    </CollapsibleTrigger>
    <CollapsiblePanel>
      <div className="stack">
        <dl className="facts">
          <div>
            <dt>Connections</dt>
            <dd className="mono">{run.connectionNames.join(', ') || '—'}</dd>
          </div>
          <div>
            <dt>Plugins</dt>
            <dd className="mono">{run.plugins.join(', ') || '—'}</dd>
          </div>
          <div>
            <dt>Workspace</dt>
            <dd className="mono">{run.workspaceId}</dd>
          </div>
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
        {run.status._tag === 'succeeded' ? (
          <div>
            <h3>Result</h3>
            <pre>{run.status.result}</pre>
          </div>
        ) : null}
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

const newWorkspace = 'new'

export const RunsPanel = ({
  runs,
  connections,
  workspaces,
  refresh,
}: {
  runs?: readonly Run[] | undefined
  connections: readonly Connection[]
  workspaces: readonly Workspace[]
  refresh: () => Promise<unknown>
}) => {
  const [prompt, setPrompt] = useState('')
  const [workspaceId, setWorkspaceId] = useState(newWorkspace)
  const workspaceItems = [
    { value: newWorkspace, label: 'New workspace' },
    ...workspaces.map((w) => ({
      value: w.id,
      label: `${w.id}${w.runningRunId ? ` (run ${w.runningRunId} running)` : ''}`,
    })),
  ]
  const [chosen, setChosen] = useState<readonly string[]>(['anthropic'])
  const [message, setMessage] = useState<string>()
  const toggle = (name: string, on: boolean) =>
    setChosen((now) => (on ? [...now, name] : now.filter((n) => n !== name)))

  return (
    <section aria-label="Runs" className="stack">
      <PanelHead title="Runs">
        A run hands one prompt to the agent of a workspace and records what it did.
      </PanelHead>
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault()
          void host((h) =>
            h.runs.start({
              payload: {
                prompt,
                connectionNames: chosen.filter((n) => connections.some((c) => c.name === n)),
                workspaceId: workspaceId === newWorkspace ? undefined : workspaceId,
              },
            }),
          ).then(
            () => (setMessage(undefined), setPrompt(''), refresh()),
            (err: Error) => setMessage(err.message),
          )
        }}
      >
        <h2>Start a run</h2>
        <Field>
          <FieldLabel>Prompt</FieldLabel>
          <Textarea rows={3} value={prompt} onValueChange={setPrompt} />
        </Field>
        <Field>
          <FieldLabel>Workspace</FieldLabel>
          <Select
            items={workspaceItems}
            value={workspaceId}
            onValueChange={(v) => v !== null && setWorkspaceId(v)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {workspaceItems.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <FieldSet>
          <FieldLegend>Connections for this run</FieldLegend>
          {connections.length === 0 ? (
            <Empty>No connections to choose from.</Empty>
          ) : (
            <FieldGroup className="choices">
              {connections.map((c) => (
                <Field key={c.name}>
                  <Checkbox
                    checked={chosen.includes(c.name)}
                    onCheckedChange={(next) => toggle(c.name, next === true)}
                  >
                    <CheckboxIndicator aria-hidden="true" />
                  </Checkbox>
                  <FieldLabel>{c.name}</FieldLabel>
                </Field>
              ))}
            </FieldGroup>
          )}
        </FieldSet>
        <InlineError message={message} />
        <div>
          <Button type="submit" data-variant="solid">
            Start run
          </Button>
        </div>
      </form>
      <h2>History</h2>
      {runs === undefined ? (
        <Empty>Loading runs…</Empty>
      ) : runs.length === 0 ? (
        <Empty>No runs yet. Start one above.</Empty>
      ) : (
        runs.map((r) => <RunItem key={r.id} run={r} />)
      )}
    </section>
  )
}

const WorkspaceView = ({
  detail: { workspace: w, runs, staleSandbox },
  refresh,
  removed,
}: {
  detail: WorkspaceDetail
  refresh: () => Promise<unknown>
  removed: () => void
}) => {
  const [message, setMessage] = useState<string>()
  const remove = () =>
    void host((h) => h.workspaces.remove({ params: { id: w.id } })).then(removed, (e: Error) =>
      setMessage(e.message),
    )
  const reset = () =>
    host((h) => h.workspaces.reset({ params: { id: w.id } })).then(
      () => (setMessage(undefined), refresh()),
      (e: Error) => setMessage(e.message),
    )
  const bySession = Map.groupBy(runs, (r) => r.sessionId)
  return (
    <div className="stack">
      <h2>
        Workspace <span className="mono">{w.id}</span>
      </h2>
      <dl className="facts">
        <div>
          <dt>Active session</dt>
          <dd className="mono">{w.sessionId}</dd>
        </div>
        <div>
          <dt>Files</dt>
          <dd className="mono">{w.files}</dd>
        </div>
        <div>
          <dt>Running run</dt>
          <dd className="mono">{w.runningRunId ?? '—'}</dd>
        </div>
        <div>
          <dt>Old agent sandbox</dt>
          <dd>{staleSandbox ? 'Not confirmed gone' : 'None'}</dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>
            <Time ms={w.createdAt} />
          </dd>
        </div>
      </dl>
      <div className="buttons">
        <AlertDialog
          onOpenChange={(open, details) => {
            if (!open && details.returnValue === 'confirm') void reset()
          }}
        >
          <AlertDialogTrigger aria-label={`Reset ${w.id}`}>Reset session</AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <div data-slot="stack">
              <AlertDialogTitle>Reset the session of workspace {w.id}?</AlertDialogTitle>
              <AlertDialogDescription>
                The next run starts a new conversation. The files and past runs stay; the old
                conversation is deleted and cannot be resumed.
              </AlertDialogDescription>
            </div>
            <div data-slot="row">
              <AlertDialogClose>Keep the session</AlertDialogClose>
              <AlertDialogClose
                data-variant="destructive"
                value="confirm"
                data-agent-confirm={`Deletes the conversation of workspace ${w.id}`}
              >
                Yes, reset {w.id}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog
          onOpenChange={(open, details) => {
            if (!open && details.returnValue === 'confirm') remove()
          }}
        >
          <AlertDialogTrigger aria-label={`Remove workspace ${w.id}`}>
            Remove workspace
          </AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <div data-slot="stack">
              <AlertDialogTitle>Remove workspace {w.id}?</AlertDialogTitle>
              <AlertDialogDescription>
                Its files, conversation transcripts and run records are deleted.
              </AlertDialogDescription>
            </div>
            <div data-slot="row">
              <AlertDialogClose>Keep workspace {w.id}</AlertDialogClose>
              <AlertDialogClose
                data-variant="destructive"
                value="confirm"
                data-agent-confirm={`Deletes workspace ${w.id} with its files, transcripts and run records`}
              >
                Yes, delete workspace {w.id}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      <InlineError message={message} />
      {[...new Set([w.sessionId, ...bySession.keys()])].map((sid) => {
        const name = `Session ${sid}${sid === w.sessionId ? ' (active)' : ''}`
        const sessionRuns = bySession.get(sid) ?? []
        return (
          <section key={sid} aria-label={name} className="stack">
            <h3>{name}</h3>
            {sessionRuns.length === 0 ? (
              <Empty>No runs in this session yet.</Empty>
            ) : (
              sessionRuns.map((r) => <RunItem key={r.id} run={r} />)
            )}
          </section>
        )
      })}
    </div>
  )
}

export const WorkspacesPanel = ({
  workspaces,
  detail,
  select,
  refresh,
}: {
  workspaces?: readonly Workspace[] | undefined
  detail?: WorkspaceDetail | undefined
  select: (id: string | undefined) => void
  refresh: () => Promise<unknown>
}) => (
  <section aria-label="Workspaces" className="stack">
    <PanelHead title="Workspaces">
      A workspace keeps an agent&apos;s files and conversation from one run to the next.
    </PanelHead>
    {workspaces === undefined ? (
      <Empty>Loading workspaces…</Empty>
    ) : workspaces.length === 0 ? (
      <Empty>No workspaces yet. Start a run to make one.</Empty>
    ) : (
      <ScrollTable label="Workspaces list">
        <thead>
          <tr>
            <th scope="col">ID</th>
            <th scope="col">Active session</th>
            <th scope="col">Created</th>
            <th scope="col">Running run</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {workspaces.map((w) => (
            <tr key={w.id}>
              <td className="mono">{w.id}</td>
              <td className="mono">{w.sessionId}</td>
              <td>
                <Time ms={w.createdAt} />
              </td>
              <td className="mono">{w.runningRunId ?? '—'}</td>
              <td className="actions">
                <Button aria-label={`Show ${w.id}`} onClick={() => select(w.id)}>
                  Show
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </ScrollTable>
    )}
    {detail ? (
      <WorkspaceView
        key={detail.workspace.id}
        detail={detail}
        refresh={refresh}
        removed={() => (select(undefined), void refresh())}
      />
    ) : null}
  </section>
)
