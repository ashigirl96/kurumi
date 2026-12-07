import type { ReactNode } from 'react'

import { absoluteTime, relativeTime } from './format.ts'

export const Time = ({ ms }: { ms: number }) => (
  <time dateTime={new Date(ms).toISOString()} title={absoluteTime(ms)}>
    {relativeTime(ms, Date.now())}
  </time>
)

export const InlineError = ({ message }: { message?: string | undefined }) =>
  message ? (
    <p role="alert" className="error">
      <span aria-hidden="true">⚠ </span>
      {message}
    </p>
  ) : null

export const PanelHead = ({ title, children }: { title: string; children: ReactNode }) => (
  <header className="panel-head">
    <h2>{title}</h2>
    <p className="muted">{children}</p>
  </header>
)

export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>

export const ScrollTable = ({ label, children }: { label: string; children: ReactNode }) => (
  <div role="region" aria-label={label} tabIndex={0} className="scroll">
    <table>
      <caption className="sr-only">{label}</caption>
      {children}
    </table>
  </div>
)
