export const dockerNames = (homeId: string, instance: string) => ({
  relay: `kurumi-relay-${homeId}-${instance}`,
  relayLabel: `kurumi.relay=${homeId}.${instance}`,
  agentLabel: `kurumi.agent=${homeId}.${instance}`,
})
