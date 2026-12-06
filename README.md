# Kurumi

A secure agent, just for me.

```mermaid
flowchart LR
    CLI["kurumi run"]
    Store[("Connection store")]

    subgraph Host["Host"]
        SDK["Claude Agent SDK"]
        Gateway["Credential Gateway"]
    end

    subgraph Docker["Docker Desktop"]
        subgraph Net["Per-run network, --internal"]
            Agent["Agent Sandbox<br/>Claude Code CLI"]
        end
        Relay["TCP relay<br/>holds no secrets"]
    end

    External["External services"]

    CLI --> SDK
    SDK <-->|"docker run, stdio"| Agent
    Agent -->|"HTTPS_PROXY, per-run token"| Relay
    Relay -->|"host.docker.internal"| Gateway
    Store -->|"named Connections only"| Gateway
    Gateway -->|"Credential attached"| External
```
