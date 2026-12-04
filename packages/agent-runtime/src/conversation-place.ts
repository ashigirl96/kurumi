/**
 * 会話の行の `thread_root` の列を、列の値から読み直さずに済む型にする。
 * 列の値は `placeOf` と `postTargetOf` だけが読み、`threadRootColumn` と `parentColumn` だけが書く。
 * 列を別の列と突き合わせる SQL（受信の `platform_message_id` との結合）は、値を作らないので、この外に残る。
 */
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

/** 本流（親の会話）の列の値 */
export const parentColumn = threadRootColumn({ kind: 'parent' })

/** 列の値を直に読む問い合わせ（1 つの列だけを選ぶもの）が、配達先の根を取るために通る */
export const postTargetOf = (threadRoot: string): string | undefined =>
  postTarget(placeOf(threadRoot))
