import { defineConfig } from 'drizzle-kit'

import { connectionsMigrations } from './src/migrations.ts'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema.ts',
  out: './migrations',
  migrations: { table: connectionsMigrations.migrationsTable },
})
