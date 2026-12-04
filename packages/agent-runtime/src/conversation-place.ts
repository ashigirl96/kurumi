/** 会話の行の `thread_root` の列を、列の値から読み直さずに済む型にする。列を読む所と書く所だけがこのファイルを通る */
export type ConversationPlace =
  | { readonly kind: 'parent' }
  | { readonly kind: 'thread'; readonly root: string }
  | { readonly kind: 'unrooted'; readonly occurrenceId: number }

export type ThreadPlace = Exclude<ConversationPlace, { readonly kind: 'parent' }>

// 回の受信の id（`occurrence:<id>`）と同じ文字列にすると、根と受信を突き合わせる問い合わせに当たる。
const unrootedPrefix = 'unrooted:'

/** 根がまだ無いスレッドの列の値を探す LIKE の式 */
export const unrootedColumnPattern = `${unrootedPrefix}%`

/** Slack の ts は `unrooted:` を含まないので、列の値から場所を一意に読める */
export const placeOf = (threadRoot: string): ConversationPlace =>
  threadRoot === ''
    ? { kind: 'parent' }
    : threadRoot.startsWith(unrootedPrefix)
      ? { kind: 'unrooted', occurrenceId: Number(threadRoot.slice(unrootedPrefix.length)) }
      : { kind: 'thread', root: threadRoot }

export const threadRootColumn = (place: ConversationPlace): string =>
  place.kind === 'parent'
    ? ''
    : place.kind === 'thread'
      ? place.root
      : `${unrootedPrefix}${place.occurrenceId}`

/** 配達先に渡すスレッドの根。本流にも、根がまだ無いスレッドにも根は無い */
export const postTarget = (place: ConversationPlace): string | undefined =>
  place.kind === 'thread' ? place.root : undefined
