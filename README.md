# Kurumi

```mermaid
flowchart LR
    Slack["Slack<br/>DM, channels"]
    Keychain["Keychain<br/>real credentials"]

    subgraph Host["Host Application"]
        Channel["Slack Channel<br/>receive, send, sender check"]
        Secrets["Instance settings and credentials"]
        Runtime["Agent Runtime<br/>Claude Agent SDK, turns, persistence, recovery"]
        Gateway["Credential Gateway<br/>credential injection"]
    end

    subgraph Docker["Docker Desktop"]
        subgraph Net["Per-turn network"]
            CLI["Claude Code CLI<br/>Bash, git, gh, npm, pip<br/>removed when the turn ends"]
        end
        Relay["TCP relay<br/>holds no secrets"]
    end

    subgraph External["External services"]
        Anthropic["Anthropic API<br/>model token injected"]
        GitHub["GitHub<br/>dedicated PAT injected"]
        Web["Web, npm, PyPI<br/>no injection, not decrypted"]
    end

    Slack <--> Channel
    Keychain --> Secrets
    Secrets -->|"real credentials"| Gateway
    Channel <--> Runtime
    Runtime -.->|"register and revoke turn token"| Gateway
    Runtime <-->|"stdio"| CLI
    CLI -->|"HTTPS_PROXY, fake token"| Relay
    Relay --> Gateway
    Gateway --> Anthropic
    Gateway --> GitHub
    Gateway --> Web
```
