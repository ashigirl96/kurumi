export const dockerNames = (homeId: string) => ({
  relay: `kurumi-relay-${homeId}`,
  relayLabel: `kurumi.relay=${homeId}`,
  agentLabel: `kurumi.agent=${homeId}`,
})
