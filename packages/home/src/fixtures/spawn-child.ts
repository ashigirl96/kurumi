import { spawn } from 'node:child_process'
import { join } from 'node:path'

import { exitCodes } from '../exit-codes.ts'
import { tryLock } from '../lock.ts'

if (tryLock(join(process.argv[2]!, 'host.lock')) === undefined) process.exit(exitCodes.lock)
spawn('sleep', ['60'], { stdio: 'ignore', detached: true }).unref()
console.log('held')
setInterval(() => {}, 2 ** 30)
