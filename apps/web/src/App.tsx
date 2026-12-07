import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { useCallback, useEffect, useState } from 'react'

import { host } from './host.ts'
import { KurumiInstructionsPanel, UserInstructionsPanel } from './instructions.tsx'
import {
  ActionsPanel,
  ConnectionsPanel,
  DeniedHostsPanel,
  HostPanel,
  RunsPanel,
  WorkspacesPanel,
} from './panels.tsx'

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

const loadStatus = () => host((c) => c.status())
const loadConnections = () => host((c) => c.connections.list())
const loadTemplates = () => host((c) => c.connections.templates())
const loadDeniedHosts = () => host((c) => c.deniedHosts.list())
const loadKurumiInstructions = () => host((c) => c.instructions.kurumi())
const loadUserInstructions = () => host((c) => c.instructions.list())
const loadActions = () => host((c) => c.actions.list())
const loadRuns = () => host((c) => c.runs.list())
const loadWorkspaces = () => host((c) => c.workspaces.list())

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
  const deniedHosts = usePoll(loadDeniedHosts, 5000)
  const kurumiInstructions = usePoll(loadKurumiInstructions, 60_000)
  const userInstructions = usePoll(loadUserInstructions, 5000)
  const templates = usePoll(loadTemplates, 60_000)
  const actions = usePoll(loadActions, 60_000)
  const runs = usePoll(loadRuns, 1000)
  const workspaces = usePoll(loadWorkspaces, 2000)
  const [selected, setSelected] = useState<string>()
  const loadDetail = useCallback(
    () =>
      selected === undefined
        ? Promise.resolve(undefined)
        : host((c) => c.workspaces.get({ params: { id: selected } })),
    [selected],
  )
  const detail = usePoll(loadDetail, 1000)
  const reachable = status.error ? false : status.value ? true : undefined

  return (
    <>
      <header className="top">
        <h1>Kurumi</h1>
        <HostIndicator reachable={reachable} />
      </header>
      <main>
        <Tabs defaultValue="host">
          <TabsList aria-label="Kurumi">
            <TabsTab value="host">Host</TabsTab>
            <TabsTab value="connections">Connections</TabsTab>
            <TabsTab value="denied-hosts">Denied Hosts</TabsTab>
            <TabsTab value="kurumi-instructions">Kurumi Instructions</TabsTab>
            <TabsTab value="user-instructions">User Instructions</TabsTab>
            <TabsTab value="actions">Actions</TabsTab>
            <TabsTab value="runs">Runs</TabsTab>
            <TabsTab value="workspaces">Workspaces</TabsTab>
          </TabsList>
          <TabsPanel value="host">
            <HostPanel status={status.value} error={status.error} />
          </TabsPanel>
          <TabsPanel value="connections">
            <ConnectionsPanel
              connections={connections.value}
              templates={templates.value ?? []}
              refresh={connections.refresh}
            />
          </TabsPanel>
          <TabsPanel value="denied-hosts">
            <DeniedHostsPanel
              hosts={deniedHosts.value}
              file={status.value && `${status.value.home}/denied-hosts`}
              error={deniedHosts.error}
              refresh={deniedHosts.refresh}
            />
          </TabsPanel>
          <TabsPanel value="kurumi-instructions">
            <KurumiInstructionsPanel
              files={kurumiInstructions.value}
              error={kurumiInstructions.error}
            />
          </TabsPanel>
          <TabsPanel value="user-instructions">
            <UserInstructionsPanel
              entries={userInstructions.value}
              file={status.value && `${status.value.home}/instructions`}
              error={userInstructions.error}
              refresh={userInstructions.refresh}
            />
          </TabsPanel>
          <TabsPanel value="actions">
            <ActionsPanel actions={actions.value} error={actions.error} />
          </TabsPanel>
          <TabsPanel value="runs">
            <RunsPanel
              runs={runs.value}
              connections={connections.value ?? []}
              workspaces={workspaces.value ?? []}
              refresh={runs.refresh}
            />
          </TabsPanel>
          <TabsPanel value="workspaces">
            <WorkspacesPanel
              workspaces={workspaces.value}
              detail={detail.value}
              select={setSelected}
              refresh={workspaces.refresh}
            />
          </TabsPanel>
        </Tabs>
      </main>
    </>
  )
}
