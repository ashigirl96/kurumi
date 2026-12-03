import { fileURLToPath } from 'node:url'

// drizzle-kit は設定を Node で読むので、Bun だけの import.meta.dir は使えない。
export const settingsMigrations = {
  migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
  // 記録用の表を共有すると、Drizzle は片方のパッケージのマイグレーションを黙って飛ばす。
  // 表の名前は既存の DB が持つ記録の名前なので、パッケージの名前に合わせて変えない。
  migrationsTable: '__drizzle_migrations_instance',
}
