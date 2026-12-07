import {
  type InstructionFile,
  type UserInstructionsEntry,
  type UserInstructionsReflection,
  userInstructionsLimits,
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
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Textarea } from '@ui-sdk/react/textarea'
import { useState } from 'react'

import { host } from './host.ts'
import { Empty, InlineError, PanelHead, ScrollTable } from './ui.tsx'

export const KurumiInstructionsPanel = ({
  files,
  error,
}: {
  files?: readonly InstructionFile[] | undefined
  error?: string | undefined
}) => (
  <section aria-label="Kurumi Instructions" className="stack">
    <PanelHead title="Kurumi Instructions">
      Kurumi&apos;s own instructions, mounted read-only into every run. You can&apos;t change them
      here; put your own in User Instructions.
    </PanelHead>
    {error !== undefined ? (
      <InlineError message={error} />
    ) : files === undefined ? (
      <Empty>Loading Kurumi Instructions…</Empty>
    ) : files.length === 0 ? (
      <Empty>No Kurumi Instructions.</Empty>
    ) : (
      files.map((f) => (
        <div key={f.path}>
          <h3 className="mono">{f.path}</h3>
          <pre>{f.content}</pre>
        </div>
      ))
    )}
  </section>
)

export type UserInstructionsIo = {
  read: (path: string) => Promise<{ content: string; hash: string }>
  write: (path: string, content: string, hash?: string) => Promise<{ hash: string }>
  remove: (path: string, hash: string) => Promise<unknown>
}

const hostIo: UserInstructionsIo = {
  read: (path) => host((c) => c.instructions.read({ query: { path } })),
  write: (path, content, hash) =>
    host((c) =>
      c.instructions.write({
        payload: hash === undefined ? { path, content } : { path, content, hash },
      }),
    ),
  remove: (path, hash) => host((c) => c.instructions.remove({ query: { path, hash } })),
}

type Draft = { path: string; content: string; hash: string | undefined }

const Editor = ({
  draft,
  io,
  close,
  refresh,
}: {
  draft: Draft
  io: UserInstructionsIo
  close: () => void
  refresh: () => Promise<unknown>
}) => {
  const [content, setContent] = useState(draft.content)
  const [hash, setHash] = useState(draft.hash)
  const [message, setMessage] = useState<string>()
  const { path } = draft
  const fail = (e: Error) => setMessage(e.message)
  const reload = () =>
    io.read(path).then((f) => (setContent(f.content), setHash(f.hash), setMessage(undefined)), fail)
  return (
    <form
      className="stack"
      aria-label={`Editing ${path}`}
      onSubmit={(e) => {
        e.preventDefault()
        void io.write(path, content, hash).then((entry) => {
          setHash(entry.hash)
          setMessage(undefined)
          return refresh()
        }, fail)
      }}
      onKeyDown={(e) => e.key === 'Escape' && close()}
    >
      <h3 className="mono">{path}</h3>
      <Field>
        <FieldLabel>Content of {path}</FieldLabel>
        <Textarea rows={16} value={content} onValueChange={setContent} />
      </Field>
      <InlineError message={message} />
      <div className="buttons">
        <Button type="submit" data-variant="solid">
          Save {path}
        </Button>
        {hash === undefined ? null : (
          <Button type="button" onClick={() => void reload()}>
            Reload {path}
          </Button>
        )}
        <Button type="button" onClick={close}>
          Close
        </Button>
        {hash === undefined ? null : (
          <AlertDialog
            onOpenChange={(open, details) => {
              if (open || details.returnValue !== 'confirm') return
              void io.remove(path, hash).then(() => (close(), refresh()), fail)
            }}
          >
            <AlertDialogTrigger data-variant="destructive">Delete {path}</AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <div data-slot="stack">
                <AlertDialogTitle>Delete {path}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Runs that start after this no longer see it.
                </AlertDialogDescription>
              </div>
              <div data-slot="row">
                <AlertDialogClose>Keep {path}</AlertDialogClose>
                <AlertDialogClose
                  data-variant="destructive"
                  value="confirm"
                  data-agent-confirm={`Deletes ${path} from User Instructions`}
                >
                  Yes, delete {path}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </form>
  )
}

export const UserInstructionsPanel = ({
  entries,
  file,
  error,
  refresh,
  io = hostIo,
}: {
  entries?: readonly UserInstructionsEntry[] | undefined
  file?: string | undefined
  error?: string | undefined
  refresh: () => Promise<unknown>
  io?: UserInstructionsIo
}) => {
  const [draft, setDraft] = useState<Draft>()
  const [newPath, setNewPath] = useState('')
  const [message, setMessage] = useState<string>()
  const open = (path: string) =>
    io.read(path).then(
      (f) => (setMessage(undefined), setDraft({ path, content: f.content, hash: f.hash })),
      (e: Error) => setMessage(e.message),
    )
  return (
    <section aria-label="User Instructions" className="stack">
      <PanelHead title="User Instructions">
        Your own CLAUDE.md and skills. Each run gets a copy; changes made during a run are reflected
        back when it ends, and edits here apply from the next run. At most{' '}
        {userInstructionsLimits.files} files, {userInstructionsLimits.fileBytes / 1024} KiB each.
      </PanelHead>
      <form
        className="add-row"
        onSubmit={(e) => {
          e.preventDefault()
          setMessage(undefined)
          setDraft({ path: newPath, content: '', hash: undefined })
          setNewPath('')
        }}
      >
        <Field>
          <FieldLabel>New file path</FieldLabel>
          <Input
            value={newPath}
            onValueChange={setNewPath}
            placeholder="skills/my-skill/SKILL.md"
          />
        </Field>
        <Button type="submit" data-variant="solid" disabled={newPath.trim() === ''}>
          Create file
        </Button>
      </form>
      <InlineError message={message} />
      {error !== undefined ? (
        <InlineError message={error} />
      ) : entries === undefined ? (
        <Empty>Loading User Instructions…</Empty>
      ) : entries.length === 0 ? (
        <Empty>No User Instructions yet.</Empty>
      ) : (
        <ScrollTable label="User Instructions files">
          <thead>
            <tr>
              <th>Path</th>
              <th>Size</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.path}>
                <td className="mono">{e.path}</td>
                <td>{e.size} B</td>
                <td className="actions">
                  <Button
                    type="button"
                    aria-label={`Open ${e.path}`}
                    onClick={() => void open(e.path)}
                  >
                    Open
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </ScrollTable>
      )}
      {draft ? (
        <Editor
          key={`${draft.path}:${draft.hash ?? 'new'}`}
          draft={draft}
          io={io}
          close={() => setDraft(undefined)}
          refresh={refresh}
        />
      ) : null}
      {file ? (
        <p className="muted">
          Kept in <span className="mono">{file}</span>.
        </p>
      ) : null}
    </section>
  )
}

const notReflectedReason = {
  sandboxNotRemoved:
    'The agent sandbox was not confirmed removed, so nothing was applied to User Instructions.',
  tooManyFiles: 'Over the file count limit, so nothing was applied to User Instructions.',
  tooLarge: 'Over the size limit, so nothing was applied to User Instructions.',
} as const

export const UserInstructionsChanges = ({
  reflection,
}: {
  reflection: UserInstructionsReflection | undefined
}) =>
  reflection === undefined ? null : (
    <div>
      <h3>User Instructions changes</h3>
      {reflection._tag === 'notReflected' ? (
        <p>{notReflectedReason[reflection.reason]}</p>
      ) : reflection.changes.length === 0 ? (
        <Empty>No changes to User Instructions.</Empty>
      ) : (
        <ScrollTable label="User Instructions changes">
          <thead>
            <tr>
              <th>Path</th>
              <th>Change</th>
              <th>Result</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {reflection.changes.map((c) => (
              <tr key={c.path}>
                <td className="mono">{c.path}</td>
                <td>{c.kind}</td>
                <td>{c.result}</td>
                <td>{c.reason ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </ScrollTable>
      )}
    </div>
  )
