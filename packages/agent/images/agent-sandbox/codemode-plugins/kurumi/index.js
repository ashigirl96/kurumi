import operations from './operations.json'

const origin = 'https://kurumi.internal'

const callOperation = async (op, input, signal) => {
  const names = [...op.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
  const path = op.path.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(input[name]))
  const init = { method: op.method, signal }
  if (op.body) {
    const body = Object.fromEntries(Object.entries(input).filter(([key]) => !names.includes(key)))
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const response = await fetch(origin + path, init)
  const text = await response.text()
  if (!response.ok) throw new Error(`${op.action} failed with ${response.status}: ${text}`)
  return text === '' ? null : JSON.parse(text)
}

export default (codemode) => {
  codemode.setName('kurumi')
  for (const op of operations)
    codemode.registerAction(op.action, {
      access: op.access,
      description: op.description,
      inputSchema: op.inputSchema,
      execute: (input, ctx) => callOperation(op, input, ctx.signal),
    })
}
