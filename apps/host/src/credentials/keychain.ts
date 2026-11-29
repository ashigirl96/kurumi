export type Keychain = {
  get(id: string): Promise<string | null>
  set(id: string, value: string): Promise<void>
  delete(id: string): Promise<boolean>
}

const service = 'kurumi'

// Bun.secrets.set は空の文字列を受けると項目を消すので、呼ぶ側で空を拒む。
export const bunKeychain: Keychain = {
  get: (id) => Bun.secrets.get({ service, name: id }),
  set: (id, value) => Bun.secrets.set({ service, name: id, value }),
  delete: (id) => Bun.secrets.delete({ service, name: id }),
}

export const memoryKeychain = (): Keychain & { readonly entries: Map<string, string> } => {
  const entries = new Map<string, string>()
  return {
    entries,
    get: async (id) => entries.get(id) ?? null,
    set: async (id, value) => void entries.set(id, value),
    delete: async (id) => entries.delete(id),
  }
}
