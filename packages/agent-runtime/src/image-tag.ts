import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const filesOf = (contextDir: string, ignored: ReadonlySet<string>, prefix = ''): string[] =>
  readdirSync(join(contextDir, prefix))
    .toSorted()
    .flatMap((entry) => {
      const name = prefix === '' ? entry : `${prefix}/${entry}`
      if (ignored.has(name)) return []
      return statSync(join(contextDir, name)).isDirectory()
        ? filesOf(contextDir, ignored, name)
        : [name]
    })

/** build のコンテキストの、`.dockerignore` が外さない全部のファイル。名前順に `パス\0中身\0` を hash して、タグにする。`.dockerignore` の行は、コンテキストの根からのパスと完全に一致するものだけを外す */
export const imageTag = (repository: string, contextDir: string) => {
  const ignored = new Set(
    readFileSync(join(contextDir, '.dockerignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== ''),
  )
  const hash = createHash('sha256')
  for (const name of filesOf(contextDir, ignored))
    hash
      .update(`${name}\0`)
      .update(readFileSync(join(contextDir, name)))
      .update('\0')
  return `${repository}:${hash.digest('hex').slice(0, 12)}`
}
