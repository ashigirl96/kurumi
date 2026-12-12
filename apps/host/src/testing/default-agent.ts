import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { agentHomeDir } from '../home.ts'

const defaultAgentId = (home: string) => {
  const db = new Database(join(home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<{ agent_id: string }, []>('select agent_id from default_agent').get()!.agent_id
  } finally {
    db.close()
  }
}

export const defaultAgentHome = (home: string) => agentHomeDir(home, defaultAgentId(home))
