# Kurumi

A secure agent, just for me.

```mermaid
flowchart TD
    CLI["CLI<br/>apps/cli, Effect CLI"]
    Web["Web<br/>apps/web, React + UI SDK on Bun.serve"]
    Contract["Host API contract<br/>packages/host-api, HttpApi"]

    subgraph Host["Host server, apps/host"]
        API["HttpApi handlers"]
        App["Kurumi service<br/>runs in memory"]
        Store[("Connection store")]
        Gateway["Credential Gateway"]
    end

    subgraph Docker["Docker Desktop"]
        subgraph Net["Per-run network, --internal"]
            Agent["Agent Sandbox<br/>Claude Code CLI"]
        end
        Relay["TCP relay<br/>holds no secrets"]
    end

    External["External services"]
    Launchd["launchd<br/>LaunchAgents dev.kurumi.host, dev.kurumi.web"]

    Launchd -.->|"keeps running"| Host
    Launchd -.->|"keeps running"| Web
    CLI -->|"HttpApiClient"| API
    Web -->|"HttpApiClient"| API
    Contract -.- CLI
    Contract -.- Web
    Contract -.- API
    API --> App
    App --> Store
    App -->|"Claude Agent SDK, docker run"| Agent
    Agent -->|"HTTPS_PROXY, per-run token"| Relay
    Relay --> Gateway
    Gateway -->|"Credential attached"| External
```
