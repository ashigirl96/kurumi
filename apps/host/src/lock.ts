import { closeSync, constants, openSync } from 'node:fs'

// fs.constants に無いので macOS の値を書く。Linux では黙って無視される。
const O_EXLOCK = 0x20
const O_SHLOCK = 0x10

export const lockSupported = process.platform === 'darwin'

/** 取れたら fd、ほかのプロセスが持っていれば undefined。 */
export const tryLock = (
  path: string,
  mode: 'shared' | 'exclusive' = 'exclusive',
): number | undefined => {
  if (!lockSupported) {
    throw new Error(`file locks need macOS (O_EXLOCK is ignored on ${process.platform})`)
  }
  try {
    return openSync(
      path,
      constants.O_RDWR |
        constants.O_CREAT |
        constants.O_NONBLOCK |
        (mode === 'shared' ? O_SHLOCK : O_EXLOCK),
      0o600,
    )
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EAGAIN') return undefined
    throw e
  }
}

export const lock = async (path: string, timeoutMs = 5000): Promise<number> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const fd = tryLock(path)
    if (fd !== undefined) return fd
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`)
    await Bun.sleep(50)
  }
}

export const release = (fd: number): void => closeSync(fd)
