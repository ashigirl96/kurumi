import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { lockSupported } from '@kurumi/home/lock'

import {
  addConnections,
  closeHarness,
  configureAgent,
  dm,
  openHarness,
  serveHost,
  until,
} from './host-test-kit.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

/** 'kurumi' が app-a で動いている Host。設定トークンを Kurumi Home に置く */
const startHost = async () => {
  await addConnections()
  await h.run(
    ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
    ['xapp-app-a', 'xoxb-app-a'],
  )
  await h.run(['migrate'])
  await configureAgent('kurumi', 'app-a')
  await h.run(['set', '--slack-user', 'U1'])
  expect((await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])).code).toBe(0)
  const host = serveHost()
  await until('kurumi connected', () => h.slack.openConnections() === 1)
  return host
}

const modal = (name: string, from = 'kurumi') => ({
  agent_name: { agent_name: { type: 'plain_text_input', value: name } },
  agent_from: {
    agent_from: { type: 'static_select', selected_option: { value: from } },
  },
})

const press = (user = 'U1') =>
  h.slack.sendShortcut({ user, callbackId: 'create_agent' }, 'xapp-app-a')

/** 確定を送り、Slack への答え（閉じるか、欄のエラーか）を返す */
const submit = async (values: ReturnType<typeof modal>, user = 'U1') => {
  const before = h.slack.acks.length
  h.slack.sendViewSubmit({ user, callbackId: 'create_agent', values }, 'xapp-app-a')
  await until('acked', () => h.slack.acks.length > before)
  return h.slack.acks.at(-1)!.payload
}

const posted = (token: string) => h.slack.posts.filter((p) => p.token === token)

describe.skipIf(!lockSupported)('creating an agent from the Slack shortcut', () => {
  test('the user opens the modal, submits a name, the new bot DMs them, and it answers, with no restart', async () => {
    const host = await startHost()
    press()
    await until('modal opened', () => h.slack.views.length === 1)
    const opened = h.slack.views[0]!
    expect(opened.token).toBe('xoxb-app-a')
    expect(opened.view).toMatchObject({
      type: 'modal',
      callback_id: 'create_agent',
      blocks: [
        { block_id: 'agent_name' },
        { block_id: 'agent_from', element: { initial_option: { value: 'kurumi' } } },
      ],
    })

    expect(await submit(modal('work'))).toBeUndefined()
    await until('new bot DMs the user', () => posted('xoxb-1-A1').length === 1)
    expect(posted('xoxb-1-A1')[0]).toMatchObject({ channel: 'D1' })
    expect(posted('xoxb-1-A1')[0]!.text).toContain('`work`')
    expect(h.slack.openConnections()).toBe(2)
    expect([...h.slack.apps.values()].map((a) => [a.name, a.deleted])).toEqual([['work', false]])
    expect(h.slack.configToken.rotations).toBe(0)

    h.slack.send(dm('e1', 'D-WORK', '1.1'), 'xapp-1-A1-1')
    await until('work replied', () => posted('xoxb-1-A1').length === 2)
    expect(posted('xoxb-1-A1')[1]).toMatchObject({ channel: 'D-WORK', text: '返事' })
    expect(host.exitCode).toBeNull()
    expect(posted('xoxb-app-a')).toEqual([])
  })

  test('someone other than the Kurumi user gets a refusal that only they see, and nothing is made', async () => {
    await startHost()
    press('U2')
    await until('refusal shown', () => h.slack.views.length === 1)
    expect(JSON.stringify(h.slack.views[0]!.view)).toContain('利用者だけ')
    expect(JSON.stringify(h.slack.views[0]!.view)).not.toContain('agent_name')

    expect(await submit(modal('work'), 'U2')).toMatchObject({
      response_action: 'errors',
      errors: { agent_name: expect.stringContaining('利用者だけ') },
    })
    expect(h.slack.apps.size).toBe(0)
  })

  test('a wrong name, a name already taken and an unknown source come back as errors in the modal, and nothing is made', async () => {
    await startHost()
    expect(await submit(modal('Bad_Name'))).toMatchObject({
      response_action: 'errors',
      errors: { agent_name: expect.stringContaining('小文字') },
    })
    expect(await submit(modal('kurumi'))).toMatchObject({
      errors: { agent_name: 'kurumi は、もうあります。' },
    })
    expect(await submit(modal('work', 'nobody'))).toMatchObject({
      errors: { agent_from: 'nobody という Agent はありません。' },
    })
    expect(h.slack.apps.size).toBe(0)
  })

  test('a failure part-way DMs the user from the bot that got the shortcut with the failed step and the command to resume, and the command resumes it', async () => {
    const host = await startHost()
    h.slack.failNext.set('apps.developerInstall', ['unknown_method'])
    expect(await submit(modal('work'))).toBeUndefined()
    await until('failure DM', () => posted('xoxb-app-a').length === 1)
    const text = posted('xoxb-app-a')[0]!.text
    expect(posted('xoxb-app-a')[0]!.channel).toBe('D1')
    expect(text).toContain('`connect`')
    expect(text).toContain('`kurumi agent create work`')
    expect(h.slack.openConnections()).toBe(1)

    const resumed = await h.run(['agent', 'create', 'work'])
    expect(resumed.out).toContain('continuing with the Slack app A1')
    await until('work connected', () => h.slack.openConnections() === 2)
    expect(h.slack.apps.size).toBe(1)
    expect(host.exitCode).toBeNull()
  })

  test('without a configuration token the modal and the submission point to kurumi slack config set', async () => {
    await startHost()
    await h.run(['slack', 'config', 'remove'])
    press()
    await until('notice shown', () => h.slack.views.length === 1)
    expect(JSON.stringify(h.slack.views[0]!.view)).toContain('kurumi slack config set')
    expect(JSON.stringify(h.slack.views[0]!.view)).not.toContain('agent_name')

    expect(await submit(modal('work'))).toMatchObject({
      errors: { agent_name: expect.stringContaining('kurumi slack config set') },
    })
    expect(h.slack.apps.size).toBe(0)
  })
})
