import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { InstructionFile } from '@kurumi/host-api'

const source = join(import.meta.dir, '..', 'kurumi-instructions')

export const readKurumiInstructions = (): InstructionFile[] => {
  const skills = (() => {
    try {
      return readdirSync(join(source, 'skills'), { recursive: true }).map(
        (p) => `skills/${String(p)}`,
      )
    } catch {
      return []
    }
  })()
  return ['CLAUDE.md', ...skills.toSorted()]
    .filter((path) => statSync(join(source, path)).isFile())
    .map((path) => ({ path, content: readFileSync(join(source, path), 'utf8') }))
}

/** Skill は Claude Code が管理者の範囲で読む `.claude/skills/` に置く */
export const writeKurumiInstructions = (managedDir: string) => {
  mkdirSync(join(managedDir, '.claude', 'skills'), { recursive: true, mode: 0o700 })
  for (const { path, content } of readKurumiInstructions()) {
    const target = join(managedDir, path.startsWith('skills/') ? `.claude/${path}` : path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, content)
  }
}
