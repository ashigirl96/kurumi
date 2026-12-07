import { expect, test } from 'bun:test'

import { deniedHostsPath } from './denied-hosts.ts'

const at = (xdg?: string) =>
  deniedHostsPath(xdg === undefined ? {} : { XDG_CONFIG_HOME: xdg }, '/home/u')

test('XDG_CONFIG_HOME が絶対パスならその下を、無い・空・相対なら ~/.config の下を読む', () => {
  expect(at('/xdg')).toBe('/xdg/kurumi/denied-hosts')
  for (const xdg of [undefined, '', 'rel/config'])
    expect(at(xdg)).toBe('/home/u/.config/kurumi/denied-hosts')
})
