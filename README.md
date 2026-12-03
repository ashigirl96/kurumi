# Kurumi

```mermaid
flowchart LR
    Slack["Slack<br/>DM, channels"]
    Store["Connection store<br/>sealed Credentials, Routes"]
    InstanceDb["Instance DB<br/>Assignments, Rules,<br/>a record per judged request"]

    subgraph Host["Host Application"]
        Channel["Slack Channel<br/>receive, send, sender check,<br/>Approval Requests in the user's DM"]
        Runtime["Agent Runtime<br/>Claude Agent SDK, turns, persistence, recovery"]
        Gateway["Credential Gateway<br/>judge, approve, attach, send"]
    end

    subgraph Docker["Docker Desktop"]
        subgraph Net["Per-turn network"]
            CLI["Agent Sandbox: Claude Code CLI<br/>Bash, git, gh, kurumi-action<br/>removed when the turn ends"]
        end
        Relay["TCP relay<br/>holds no secrets"]
        Connector["Connector Sandbox<br/>Codemode or MCP client<br/>no network, no Credential"]
    end

    subgraph External["External services"]
        Services["Anthropic, GitHub, OAuth and MCP services<br/>the Connection's Credential attached"]
        Web["Web, npm, PyPI<br/>Egress Policy, no Credential, not decrypted"]
    end

    Slack <--> Channel
    Channel <--> Runtime
    Runtime -.->|"register and revoke turn token"| Gateway
    Runtime <-->|"stdio"| CLI
    CLI -->|"HTTPS_PROXY, fake token;<br/>Actions at kurumi.invalid"| Relay
    Relay --> Gateway
    Gateway <-->|"stdio: Action calls<br/>and the requests they make"| Connector
    Gateway -->|"ask"| Channel
    Store --> Gateway
    InstanceDb <--> Gateway
    Gateway --> Services
    Gateway --> Web
```
