import type { Connection, HostStatus, Run, Template } from '@kurumi/host-api'
import { Button } from '@ui-sdk/react/button'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Textarea } from '@ui-sdk/react/textarea'
import { useCallback, useEffect, useState } from 'react'

import { host } from './host.ts'

/** Host の状態を `ms` ごとに読み直す。Web は状態を持たず、表示するだけ */
const usePoll = <A,>(load: () => Promise<A>, ms: number) => {
  const [value, setValue] = useState<A>()
  const [error, setError] = useState<string>()
  const refresh = useCallback(
    () =>
      load().then(
        (v) => (setValue(v), setError(undefined)),
        (e: Error) => setError(e.message),
      ),
    [load],
  )
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), ms)
    return () => clearInterval(timer)
  }, [refresh, ms])
  return { value, error, refresh }
}

const time = (ms: number) => new Date(ms).toLocaleString()

const destinations = (c: Pick<Connection, 'destinations'>) =>
  c.destinations.map((d) => `${d.host}:${d.port}`).join(' ')

const loadStatus = () => host((c) => c.status())
const loadConnections = () => host((c) => c.connections.list())
const loadTemplates = () => host((c) => c.connections.templates())
const loadRuns = () => host((c) => c.runs.list())

const HostPanel = ({ status, error }: { status?: HostStatus; error?: string }) => (
  <section>
    {error ? <p className="error">{error}</p> : null}
    {status ? (
      <dl>
        <dt>home</dt>
        <dd>{status.home}</dd>
        <dt>pid</dt>
        <dd>{status.pid}</dd>
        <dt>started</dt>
        <dd>{time(status.startedAt)}</dd>
        <dt>running runs</dt>
        <dd>{status.runningRuns}</dd>
      </dl>
    ) : null}
  </section>
)

const ConnectionsPanel = ({
  connections,
  templates,
  refresh,
}: {
  connections: readonly Connection[]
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

  return (
    <section>
      <table>
        <thead>
          <tr>
            <th>name</th>
            <th>destinations</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {connections.map((c) => (
            <tr key={c.name}>
              <td>{c.name}</td>
              <td>{destinations(c)}</td>
              <td>
                <Button
                  onClick={() =>
                    act(() => host((h) => h.connections.remove({ params: { name: c.name } })))
                  }
                >
                  remove
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>add</h3>
      <form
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
        <Field>
          <FieldLabel>template</FieldLabel>
          <select value={template} onChange={(e) => setTemplate(e.target.value)}>
            {templates.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name} ({destinations(t)})
              </option>
            ))}
          </select>
        </Field>
        <Field>
          <FieldLabel>name (optional)</FieldLabel>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel>secret</FieldLabel>
          <Input
            type="password"
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        </Field>
        <Button type="submit">add</Button>
      </form>
      {message ? <p className="error">{message}</p> : null}
    </section>
  )
}

const RunsPanel = ({
  runs,
  connections,
  refresh,
}: {
  runs: readonly Run[]
  connections: readonly Connection[]
  refresh: () => Promise<unknown>
}) => {
  const [prompt, setPrompt] = useState('')
  const [chosen, setChosen] = useState<readonly string[]>(['anthropic'])
  const [message, setMessage] = useState<string>()
  const toggle = (name: string, on: boolean) =>
    setChosen((now) => (on ? [...now, name] : now.filter((n) => n !== name)))

  return (
    <section>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void host((h) => h.runs.start({ payload: { prompt, connectionNames: chosen } })).then(
            () => (setMessage(undefined), setPrompt(''), refresh()),
            (err: Error) => setMessage(err.message),
          )
        }}
      >
        <Field>
          <FieldLabel>prompt</FieldLabel>
          <Textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        <fieldset>
          <legend>connections</legend>
          {connections.map((c) => (
            <label key={c.name}>
              <Checkbox
                checked={chosen.includes(c.name)}
                onCheckedChange={(next) => toggle(c.name, next === true)}
              >
                <CheckboxIndicator aria-hidden="true">✓</CheckboxIndicator>
              </Checkbox>
              {c.name}
            </label>
          ))}
        </fieldset>
        <Button type="submit">start</Button>
      </form>
      {message ? <p className="error">{message}</p> : null}
      {runs.map((r) => (
        <details key={r.id} open={r.status._tag === 'running'}>
          <summary>
            <span className={`status ${r.status._tag}`}>{r.status._tag}</span> {r.id}{' '}
            {time(r.startedAt)} {r.prompt}
          </summary>
          <dl>
            <dt>connections</dt>
            <dd>{r.connectionNames.join(', ')}</dd>
            <dt>workspace</dt>
            <dd>{r.workspace}</dd>
            {r.finishedAt ? (
              <>
                <dt>finished</dt>
                <dd>{time(r.finishedAt)}</dd>
              </>
            ) : null}
            {r.status._tag === 'succeeded' ? (
              <>
                <dt>result</dt>
                <dd>
                  <pre>{r.status.result}</pre>
                </dd>
              </>
            ) : null}
            {r.status._tag === 'failed' ? (
              <>
                <dt>reason</dt>
                <dd>
                  <pre>{r.status.reason}</pre>
                </dd>
              </>
            ) : null}
          </dl>
          <h4>gateway events</h4>
          <table>
            <tbody>
              {r.events.map((e, i) => (
                <tr key={i}>
                  <td>{e.kind}</td>
                  <td>{'connection' in e ? e.connection : ''}</td>
                  <td>{e.host ? `${e.host}:${e.port}` : ''}</td>
                  <td>{'method' in e ? `${e.method} ${e.path}` : ''}</td>
                  <td>{e.status ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ))}
    </section>
  )
}

export const App = () => {
  const status = usePoll(loadStatus, 2000)
  const connections = usePoll(loadConnections, 5000)
  const templates = usePoll(loadTemplates, 60_000)
  const runs = usePoll(loadRuns, 1000)

  return (
    <main>
      <h1>Kurumi</h1>
      <Tabs defaultValue="host">
        <TabsList aria-label="Kurumi">
          <TabsTab value="host">Host</TabsTab>
          <TabsTab value="connections">Connections</TabsTab>
          <TabsTab value="runs">Runs</TabsTab>
        </TabsList>
        <TabsPanel value="host">
          <HostPanel status={status.value} error={status.error} />
        </TabsPanel>
        <TabsPanel value="connections">
          <ConnectionsPanel
            connections={connections.value ?? []}
            templates={templates.value ?? []}
            refresh={connections.refresh}
          />
        </TabsPanel>
        <TabsPanel value="runs">
          <RunsPanel
            runs={runs.value ?? []}
            connections={connections.value ?? []}
            refresh={runs.refresh}
          />
        </TabsPanel>
      </Tabs>
    </main>
  )
}
