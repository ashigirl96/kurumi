import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { host } from './host.ts'
import {
  ActionsPanel,
  AgentsPanel,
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

export const App = () => {
  const status = usePoll(loadStatus, 2000)
  const connections = usePoll(loadConnections, 5000)
  const agents = usePoll(loadAgents, 5000)
  // Grants と Actions の画面が見ている Agent。省くと Default Agent
  const [agent, setAgent] = useState<string>()
  const loadGrants = useCallback(() => host((c) => c.grants.list({ query: { agent } })), [agent])
  const loadActions = useCallback(() => host((c) => c.actions.list({ query: { agent } })), [agent])
  const grants = usePoll(loadGrants, 5000)
  const templates = usePoll(loadTemplates, 60_000)
  const actions = usePoll(loadActions, 5000)
  const runs = usePoll(loadRuns, 1000)
  const [sessionAgent, setSessionAgent] = useState<string>()
  const loadSessions = useCallback(
    () => host((c) => c.sessions.list({ query: { agent: sessionAgent } })),
    [sessionAgent],
  )
  const sessions = usePoll(loadSessions, 2000)
  const [scheduleAgent, setScheduleAgent] = useState<string>()
  const loadSchedules = useCallback(
    () => host((c) => c.schedules.list({ query: { agent: scheduleAgent } })),
    [scheduleAgent],
  )
  const schedules = usePoll(loadSchedules, 5000)
  const [tab, setTab] = useState('host')
  const [selected, setSelected] = useState<string>()
  const [selectedSchedule, setSelectedSchedule] = useState<string>()
  const [focusedRun, setFocusedRun] = useState<string>()
  const navigate = useMemo(
    () => ({
      schedule: (id: string) => (setSelectedSchedule(id), setTab('schedules')),
      run: (id: string) => (setFocusedRun(id), setTab('runs')),
      session: (id: string) => (setSelected(id), setTab('sessions')),
    }),
    [],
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
  const reachable = status.error ? false : status.value ? true : undefined

  return (
    <>
      <header className="top">
        <h1>Kurumi</h1>
        <HostIndicator reachable={reachable} />
      </header>
      <main>
        <Navigate.Provider value={navigate}>
          <Tabs value={tab} onValueChange={(next) => next !== null && setTab(next)}>
            <TabsList aria-label="Kurumi">
              <TabsTab value="host">Host</TabsTab>
              <TabsTab value="agents">Agents</TabsTab>
              <TabsTab value="connections">Connections</TabsTab>
              <TabsTab value="grants">Grants</TabsTab>
              <TabsTab value="actions">Actions</TabsTab>
              <TabsTab value="runs">Runs</TabsTab>
              <TabsTab value="sessions">Sessions</TabsTab>
              <TabsTab value="schedules">Schedules</TabsTab>
            </TabsList>
            <TabsPanel value="host">
              <HostPanel status={status.value} error={status.error} />
            </TabsPanel>
            <TabsPanel value="agents">
              <AgentsPanel
                agents={agents.value}
                refresh={() => Promise.all([agents.refresh(), grants.refresh(), actions.refresh()])}
              />
            </TabsPanel>
            <TabsPanel value="connections">
              <ConnectionsPanel
                connections={connections.value}
                templates={templates.value ?? []}
                refresh={connections.refresh}
              />
            </TabsPanel>
            <TabsPanel value="grants">
              <GrantsPanel
                grants={grants.value}
                connections={connections.value}
                agents={agents.value}
                agent={agent}
                selectAgent={setAgent}
                refresh={grants.refresh}
              />
            </TabsPanel>
            <TabsPanel value="actions">
              <ActionsPanel
                actions={actions.value}
                error={actions.error}
                agents={agents.value}
                agent={agent}
                selectAgent={setAgent}
              />
            </TabsPanel>
            <TabsPanel value="runs">
              <RunsPanel
                runs={runs.value}
                sessions={sessions.value ?? []}
                agents={agents.value}
                focus={focusedRun}
                refresh={runs.refresh}
              />
            </TabsPanel>
            <TabsPanel value="sessions">
              <SessionsPanel
                sessions={sessions.value}
                agents={agents.value}
                agentFilter={sessionAgent}
                filterAgent={setSessionAgent}
                detail={detail.value}
                select={setSelected}
                refresh={() => Promise.all([sessions.refresh(), detail.refresh()])}
              />
            </TabsPanel>
            <TabsPanel value="schedules">
              <SchedulesPanel
                schedules={schedules.value}
                agents={agents.value}
                agentFilter={scheduleAgent}
                filterAgent={setScheduleAgent}
                detail={scheduleDetail.value}
                select={setSelectedSchedule}
                refresh={() => Promise.all([schedules.refresh(), scheduleDetail.refresh()])}
              />
            </TabsPanel>
          </Tabs>
        </Navigate.Provider>
      </main>
    </>
  )
}
