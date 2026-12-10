import { lstatSync, mkdirSync } from 'node:fs'

import { Predicate } from 'effect'

export const errorCode = (e: unknown) =>
  Predicate.hasProperty(e, 'code') && Predicate.isString(e.code) ? e.code : undefined

/** 再帰しない mkdir を親から順に使う。再帰の mkdir は Agent が置いたリンクを辿ってしまう */
export const ensureRealDir = (path: string) => {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (e) {
    if (errorCode(e) !== 'EEXIST') throw e
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a real directory`)
}
