// Usage: bun .claude/skills/verify/scripts/keychain.ts seed|delete <run dir>
// keys.json の偽の値を、本物のログイン鍵束（service kurumi、account は乱数の id）に置く・消す。
const [action, run] = process.argv.slice(2)
if ((action !== 'seed' && action !== 'delete') || !run) {
  console.error('usage: bun keychain.ts seed|delete <run dir>')
  process.exit(2)
}
const keys: Record<string, string> = await Bun.file(`${run}/keys.json`).json()
for (const [name, value] of Object.entries(keys)) {
  if (action === 'seed') await Bun.secrets.set({ service: 'kurumi', name, value })
  else await Bun.secrets.delete({ service: 'kurumi', name })
  console.log(`${action} kurumi/${name}`)
}
