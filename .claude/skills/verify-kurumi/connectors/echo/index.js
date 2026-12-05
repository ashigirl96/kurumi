// oxlint-disable-next-line import/no-absolute-path -- Codemode は Connector Sandbox のイメージの /opt/connector にだけあり、足した Connector の木からは解決できない
import * as codemode from '/opt/connector/node_modules/@shiftlabs/codemode/dist/index.js'

const credential = codemode.staticCredential({
  id: 'echo',
  auth: { kind: 'bearer' },
  local: { secret: 'token' },
  targets: { api: { baseUrl: 'https://postman-echo.com/', methods: ['GET'] } },
})

export default function (rl) {
  rl.setName('echo')
  rl.setCredential(credential)
  rl.registerAction('ping.get', {
    access: 'read',
    description:
      'GET postman-echo.com/get with the given word as the query parameter w, and return what the service echoed',
    inputSchema: { word: { type: 'string', required: true } },
    async execute(input, ctx) {
      const r = await codemode.credentialJson(ctx, credential, 'echo', {
        target: 'api',
        method: 'GET',
        path: 'get',
        query: { w: input.word },
      })
      return { echoed: r.args?.w ?? null }
    },
  })
}
