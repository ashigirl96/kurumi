import { slackManifest } from '../../../../packages/slack-channel/src/channel.ts'

const [name] = process.argv.slice(2)
if (!name) throw new Error('usage: bun slack-manifest.ts <app name>')
console.log(JSON.stringify(slackManifest(name)))
