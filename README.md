# Kurumi

```mermaid
flowchart LR
    Slack["Slack<br/>DM, channels"]
    Store["Connection store<br/>sealed credentials"]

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
    Store --> Secrets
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

## Connecting with OAuth

Register the OAuth Client you created at the provider once, then make as many Connections from it as you need. The two endpoints you give are the only places Kurumi sends the Credential to, so type them yourself; after you change them with `oauth-client update`, Connections stop sending until `connection reconnect` confirms them again.

```sh
kurumi oauth-client add acme --client-id <id> \
  --authorization-endpoint https://auth.example.com/authorize \
  --token-endpoint https://auth.example.com/token      # asks for the client secret; add --public for a client without one
kurumi connection connect acme-mail --client acme --destination api.example.com --scope mail.read
```

`connection connect` prints a URL. Open it, consent, and the provider returns to `http://127.0.0.1:<port>/callback` on the machine that runs the command. Register that address at the provider; add `--port <port>` to use a fixed one.

On a machine without a browser, forward the return address over SSH from the machine that has one, then open the URL there:

```sh
ssh -L <port>:127.0.0.1:<port> <host>
```

When the provider revokes the grant, the Connection becomes `reconnect`, requests stop at the Host, and the Agent tells you in the conversation to run `kurumi connection reconnect <name>`. Reconnecting keeps the name, Assignments, and Rules.
