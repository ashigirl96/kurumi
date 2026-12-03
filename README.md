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

Every request that leaves with a Credential goes through one path in the Credential Gateway. The Host finds the Connection by destination among the Agent's Assignments, then judges the request against the Rules and the Default Decision. When the answer is ask, the Host holds the request and sends an Approval Request to the user's DM. Only then does it attach the Credential and send. A record of each judged request is written to the Instance DB. The Agent calls Connector Actions with `kurumi-action`, which goes to the reserved host `kurumi.invalid`. The Action runs in a Connector Sandbox with no network, and every request the Action makes comes back to the Host and takes the same path.

## Connecting with OAuth

Register the OAuth Client you created at the provider once, then make as many Connections from it as you need. The two endpoints you give are the only places Kurumi sends the Credential to, so type them yourself; after you change them with `oauth-client update`, Connections stop sending until `connection reconnect` confirms them again.

```sh
kurumi oauth-client add acme --client-id <id> \
  --authorization-endpoint https://auth.example.com/authorize \
  --token-endpoint https://auth.example.com/token      # asks for the client secret; add --public for a client without one
kurumi connection connect acme-mail --client acme --destination api.example.com --scope mail.read
```

For Google, add `--authorize-param access_type=offline --authorize-param prompt=consent` to `oauth-client add`; without them Google gives no refresh token and the Connection stops working when the access token expires an hour later. `--authorize-param name=value` adds any value to the authorization request except the ones Kurumi sets itself, and `oauth-client update --authorize-param` replaces them.

`connection connect` prints a URL. Open it, consent, and the provider returns to `http://127.0.0.1:<port>/callback` on the machine that runs the command. Register that address at the provider; add `--port <port>` to use a fixed one.

On a machine without a browser, forward the return address over SSH from the machine that has one, then open the URL there:

```sh
ssh -L <port>:127.0.0.1:<port> <host>
```

When the provider revokes the grant, the Connection becomes `reconnect`, requests stop at the Host, and the Agent tells you in the conversation to run `kurumi connection reconnect <name>`. Reconnecting keeps the name, Assignments, and Rules.

How long a grant lasts depends on the provider:

- Google: while the OAuth app's publishing status is Testing, Google expires the refresh token after 7 days, so reconnect once a week or publish the app.
- Slack's official MCP server, with an app that has neither PKCE nor token rotation turned on: the user token never expires and there is no refresh token. Reconnect only after you or a workspace admin revoke the app.

`connection connect` and `reconnect` tell you when the provider returned no refresh token and the access token expires.

## Remote MCP servers

A remote MCP server is a Route of a Connection. The MCP client runs in a Connector Sandbox without a network or a credential; the Host reads each request as one JSON-RPC message, rebuilds it from the keys it knows, adds the headers and the token itself, and sends it. It refuses, without sending, a body that two parsers could read differently (duplicate or case-folded keys, a batch), a method it does not know, a body without a method (an answer to a server question), and a second request. Questions from the server are never answered. Kurumi asks for MCP version 2025-11-25 and also accepts 2025-06-18 when the server chooses it; it refuses any other version. Only POST is used.

```sh
kurumi connection connect mail --mcp https://mcp.example.com/mcp   # a server that accepts dynamic registration: you confirm only the authorization server
kurumi connection connect mail --mcp https://mcp.example.com/mcp --client acme   # a client you registered yourself
kurumi connection route add mail --mcp https://mcp.example.com/mcp   # for a Connection you made another way; run it again to confirm changed tool definitions
kurumi rule add dev mail --decision allow --rpc tools/call --tool read_channel
```

Slack's official MCP server takes no dynamic registration. Create a Slack app inside the workspace with the user scopes the tools need (for example `search:read.public`, `channels:history`, `chat:write`), turn on its MCP server setting, add the redirect URL `http://127.0.0.1:<port>/callback`, and leave PKCE off: turning it on makes the app a public client for good. Give each Kurumi Home its own app. Slack hands the same user the same token for the same app, so a development Host and the production Host on one app share one token, and revoking it for one stops the other.

```sh
kurumi oauth-client add slack-mcp --client-id <id> \
  --authorization-endpoint https://slack.com/oauth/v2_user/authorize \
  --token-endpoint https://slack.com/api/oauth.v2.user.access          # asks for the client secret
kurumi connection connect slack --mcp https://mcp.slack.com/mcp --client slack-mcp \
  --scope 'search:read.public channels:history chat:write' --port <port>
```

The authorization and token requests carry `resource=<the MCP URL>` (RFC 8707), and a server whose metadata names another resource is refused; pass `--no-resource` with `--client` for a server that refuses the parameter.

The tool definitions you saw are pinned by their sha256. A tool whose definition changed afterwards goes to approval until you confirm it again, even if a Rule allows it; on a Connection you allowed broadly (Default Decision `allow`) it goes through, is recorded as changed, and you get one DM. `initialize` and `tools/list` pass unless a Rule or a Default Decision of `deny` stops them. The Agent finds the tools with `describe` as Actions (including the output definition) and calls them like any Action.

