# Kurumi

A secure agent, just for me.

```mermaid
flowchart LR
    Slack["Slack"]
    Store[("Connection store")]
    HomeDb[("Kurumi Home DB")]

    subgraph Host["Host Application"]
        Channel["Slack Channel"]
        Runtime["Agent Runtime"]
        Gateway["Credential Gateway"]
    end

    subgraph Docker["Docker Desktop"]
        Agent["Agent Sandbox"]
        Relay["TCP relay"]
        Connector["Connector Sandbox"]
    end

    External["External services"]

    Slack <--> Channel
    Channel <--> Runtime
    Runtime <--> Agent
    Agent --> Relay
    Relay --> Gateway
    Gateway <--> Connector
    Gateway -->|"ask"| Channel
    Gateway --> External
    Runtime <--> HomeDb
    Gateway <--> HomeDb
    Store --> Gateway
```

## Agent Sandbox

```mermaid
flowchart LR
    Runtime["Agent Runtime"]
    Gateway["Credential Gateway"]

    subgraph Net["Per-turn network, --internal"]
        CLI["Claude Code CLI<br/>Bash, git, gh, kurumi-action<br/>read-only root, no capabilities,<br/>removed when the turn ends"]
    end

    Mounts["mounts<br/>workspace with Memory, home,<br/>Agent config, CA bundle"]
    Relay["TCP relay<br/>holds no secrets,<br/>joins every turn network"]

    Runtime -->|"docker run --rm, stdio"| CLI
    Mounts --- CLI
    CLI -->|"HTTPS_PROXY, fake turn token;<br/>Actions at kurumi.invalid"| Relay
    Relay -->|"host.docker.internal"| Gateway
```

## Connector Sandbox

```mermaid
flowchart LR
    Gateway["Credential Gateway"]
    Engine["Codemode or MCP client<br/>no network, no Credential"]

    Gateway -->|"stdio: Action call<br/>or Wake Check script"| Engine
    Engine -->|"stdio: each request"| Gateway
    Gateway -->|"the response or the refusal"| Engine
```
