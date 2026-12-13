import type { Agent, Connection } from '@kurumi/host-api'
import { Button } from '@ui-sdk/react/button'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { host } from './host.ts'
import {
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
} from './panels.tsx'

/** Host の状態を `ms` ごとに読み直す。Web は状態を持たず、表示するだけ */
export const usePoll = <A,>(load: () => Promise<A>, ms: number) => {
  // 値を読み出し先ごとに持つ。前の Agent の行に今の Agent への操作を付けないため
  const [result, setResult] = useState<{ load: () => Promise<A>; value?: A; error?: string }>()
  const latest = useRef(load)
  const refresh = useCallback(
    () =>
      load().then(
        (value) => latest.current === load && setResult({ load, value }),
        (e: Error) =>
          latest.current === load &&
          setResult((r) => ({
            load,
            value: r?.load === load ? r.value : undefined,
            error: e.message,
          })),
      ),
    [load],
  )
  useEffect(() => {
    latest.current = load
    void refresh()
    const timer = setInterval(() => void refresh(), ms)
    return () => clearInterval(timer)
  }, [load, refresh, ms])
  const current = result?.load === load ? result : undefined
  return { value: current?.value, error: current?.error, refresh }
}

const loadStatus = () => host((c) => c.status())
const loadConnections = () => host((c) => c.connections.list())
const loadAgents = () => host((c) => c.agents.list())
const loadTemplates = () => host((c) => c.connections.templates())
const loadRuns = () => host((c) => c.runs.list())

const HostIndicator = ({ reachable }: { reachable: boolean | undefined }) => {
  const state = reachable === undefined ? 'checking' : reachable ? 'up' : 'down'
  const text = { checking: 'Checking Host…', up: 'Host reachable', down: 'Host unreachable' }[state]
  return (
    <p role="status" className="indicator" data-state={state}>
      <span aria-hidden="true" className="dot" />
      {text}
    </p>
  )
}

type Page = Agent | 'new' | 'all' | 'connections' | 'host'

export const App = () => {
  const status = usePoll(loadStatus, 2000)
  const connections = usePoll(loadConnections, 5000)
  const agents = usePoll(loadAgents, 5000)
  const templates = usePoll(loadTemplates, 60_000)
  const [page, setPage] = useState<Page>()
  const [tab, setTab] = useState('grants')
  const agent =
    typeof page === 'string'
      ? undefined
      : agents.value?.find((a) =>
          page ? a.name === page.name && a.createdAt === page.createdAt : a.default,
        )
  const reachable = status.error ? false : status.value ? true : undefined

  return (
    <>
      <header className="top">
        <h1>Kurumi</h1>
        <HostIndicator reachable={reachable} />
      </header>
      <div className="layout">
        <nav aria-label="Kurumi" className="sidebar">
          <div className="nav-group">
            <h2>Agents</h2>
            {agents.value?.map((a) => (
              <Button
                key={a.name}
                aria-current={agent === a ? 'page' : undefined}
                onClick={() => setPage(a)}
              >
                <span className="agent-name">{a.name}</span>
                {a.default ? <span className="default-mark">Default</span> : null}
              </Button>
            ))}
            <Button
              aria-current={page === 'new' ? 'page' : undefined}
              onClick={() => {
                setTab('grants')
                setPage('new')
              }}
            >
              <span aria-hidden="true">+</span> New agent
            </Button>
          </div>
          <div className="nav-group">
            <h2>Shared</h2>
            <Button
              aria-current={page === 'all' ? 'page' : undefined}
              onClick={() => setPage('all')}
            >
              All activity
            </Button>
            <Button
              aria-current={page === 'connections' ? 'page' : undefined}
              onClick={() => setPage('connections')}
            >
              Connections
            </Button>
            <Button
              aria-current={page === 'host' ? 'page' : undefined}
              onClick={() => setPage('host')}
            >
              Host
            </Button>
          </div>
        </nav>
        <main>
          {agents.error ? (
            <p role="alert" className="error">
              {agents.error}
            </p>
          ) : null}
          {page === 'host' ? (
            <HostPanel status={status.value} error={status.error} />
          ) : page === 'connections' ? (
            <ConnectionsPanel
              connections={connections.value}
              templates={templates.value ?? []}
              refresh={connections.refresh}
            />
          ) : page === 'new' ? (
            <CreateAgent
              created={(created) => {
                void agents.refresh().then(() => {
                  setPage((p) => (p === 'new' ? created : p))
                })
              }}
            />
          ) : page === 'all' ? (
            <Activity />
          ) : agent ? (
            <Activity
              key={`${agent.name}:${agent.createdAt}`}
              scope={{
                agent,
                tab,
                setTab,
                refresh: agents.refresh,
                connections: connections.value,
                openConnections: () => setPage('connections'),
              }}
            />
          ) : agents.error ? null : agents.value ? (
            <p>This agent is no longer available. Choose another agent from Agents.</p>
          ) : (
            <p>Loading agents…</p>
          )}
        </main>
      </div>
    </>
  )
}

const Access = ({
  agent,
  connections,
  openConnections,
}: {
  agent: string
  connections: readonly Connection[] | undefined
  openConnections: () => void
}) => {
  const loadGrants = useCallback(() => host((c) => c.grants.list({ query: { agent } })), [agent])
  const grants = usePoll(loadGrants, 5000)
  return (
    <>
      {grants.error ? (
        <p role="alert" className="error">
          {grants.error}
        </p>
      ) : null}
      {connections?.length === 0 && grants.value?.length === 0 ? (
        <section className="stack" aria-label="Grants">
          <h2>Grants</h2>
          <p>
            To run {agent}, add a shared connection for the model API, then return here to grant
            access.
          </p>
          <div>
            <Button data-variant="solid" onClick={openConnections}>
              Add a shared connection
            </Button>
          </div>
        </section>
      ) : (
        <GrantsPanel
          grants={grants.value}
          connections={connections}
          agent={agent}
          refresh={grants.refresh}
        />
      )}
    </>
  )
}

const Actions = ({ agent }: { agent: string }) => {
  const loadActions = useCallback(() => host((c) => c.actions.list({ query: { agent } })), [agent])
  const actions = usePoll(loadActions, 5000)
  return <ActionsPanel actions={actions.value} error={actions.error} />
}

type Scope = {
  agent: Agent
  connections: readonly Connection[] | undefined
  refresh: () => Promise<unknown>
  openConnections: () => void
  tab: string
  setTab: (tab: string) => void
}

const Activity = ({ scope }: { scope?: Scope }) => {
  const agent = scope?.agent.name
  const [allTab, setAllTab] = useState('runs')
  const tab = scope?.tab ?? allTab
  const setTab = scope?.setTab ?? setAllTab
  const runs = usePoll(loadRuns, 1000)
  const loadSessions = useCallback(
    () => host((c) => c.sessions.list({ query: { agent } })),
    [agent],
  )
  const sessions = usePoll(loadSessions, 2000)
  const loadSchedules = useCallback(
    () => host((c) => c.schedules.list({ query: { agent } })),
    [agent],
  )
  const schedules = usePoll(loadSchedules, 5000)
  const sessionIds = new Set(sessions.value?.map((s) => s.id))
  const history =
    agent === undefined
      ? runs.value
      : sessions.value && runs.value?.filter((r) => sessionIds.has(r.sessionId))
  const [selected, setSelected] = useState<string>()
  const [selectedSchedule, setSelectedSchedule] = useState<string>()
  const [focusedRun, setFocusedRun] = useState<string>()
  const navigate = useMemo(
    () => ({
      schedule: (id: string) => (setSelectedSchedule(id), setTab('schedules')),
      run: (id: string) => (setFocusedRun(id), setTab('runs')),
      session: (id: string) => (setSelected(id), setTab('sessions')),
    }),
    [setTab],
  )
  const loadDetail = useCallback(
    () =>
      selected === undefined
        ? Promise.resolve(undefined)
        : host((c) => c.sessions.get({ params: { id: selected } })),
    [selected],
  )
  const detail = usePoll(loadDetail, 1000)
  const loadScheduleDetail = useCallback(
    () =>
      selectedSchedule === undefined
        ? Promise.resolve(undefined)
        : host((c) => c.schedules.get({ params: { id: selectedSchedule } })),
    [selectedSchedule],
  )
  const scheduleDetail = usePoll(loadScheduleDetail, 1000)

  return (
    <Navigate.Provider value={navigate}>
      <h2 className="scope-title">{agent ?? 'All activity'}</h2>
      <Tabs value={tab} onValueChange={(next) => next !== null && setTab(next)}>
        <TabsList aria-label={agent ?? 'All activity'}>
          {scope ? <TabsTab value="grants">Grants</TabsTab> : null}
          {scope ? <TabsTab value="actions">Actions</TabsTab> : null}
          <TabsTab value="runs">Runs</TabsTab>
          <TabsTab value="sessions">Sessions</TabsTab>
          <TabsTab value="schedules">Schedules</TabsTab>
          {scope ? <TabsTab value="settings">Settings</TabsTab> : null}
        </TabsList>
        {scope ? (
          <>
            <TabsPanel value="grants">
              <Access
                agent={scope.agent.name}
                connections={scope.connections}
                openConnections={scope.openConnections}
              />
            </TabsPanel>
            <TabsPanel value="actions">
              <Actions agent={scope.agent.name} />
            </TabsPanel>
            <TabsPanel value="settings">
              <AgentSettings agent={scope.agent} refresh={scope.refresh} />
            </TabsPanel>
          </>
        ) : null}
        <TabsPanel value="runs">
          <RunsPanel
            runs={history}
            sessions={sessions.value ?? []}
            agent={agent}
            focus={focusedRun}
            refresh={() => Promise.all([runs.refresh(), sessions.refresh()])}
          />
        </TabsPanel>
        <TabsPanel value="sessions">
          <SessionsPanel
            sessions={sessions.value}
            detail={detail.value}
            select={setSelected}
            refresh={() => Promise.all([sessions.refresh(), detail.refresh()])}
          />
        </TabsPanel>
        <TabsPanel value="schedules">
          <SchedulesPanel
            schedules={schedules.value}
            agent={agent}
            detail={scheduleDetail.value}
            select={setSelectedSchedule}
            refresh={() => Promise.all([schedules.refresh(), scheduleDetail.refresh()])}
          />
        </TabsPanel>
      </Tabs>
    </Navigate.Provider>
  )
}
