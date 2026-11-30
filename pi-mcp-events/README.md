# pi-mcp-events

A pi extension that manages MCP events on the servers `/mcp` already knows.

[SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md) is Final (merged 19 Nov 2026). The Beta spec is [events.mdx](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/24727f38a180b1bde5df1c6eae580ea0a0b703ee/specification/beta/events/events.mdx) at commit `24727f3` (merged `c77b843`). The extension id is `io.modelcontextprotocol/events`, a key in `capabilities.extensions`. This package reads that key. A prototype that still advertises a top-level `events` capability is accepted too. The client speaks protocol `2026-07-28` and calls poll, push, and webhook when a server advertises them.

SEP-3415 lets a client declare the same identifier with an empty settings object in per-request capabilities. Every request this package sends does that.

Pi's own MCP client does not implement events. pi 1.6.0 still requests protocol `2025-11-25` during `initialize` and also accepts `2025-06-18`, `2025-03-26`, and `2024-11-05`. It does not offer `2026-07-28`. This package opens its own connection: `server/discover` first, then every request carries `io.modelcontextprotocol/protocolVersion: "2026-07-28"` in `_meta`. A server that only speaks `2025-11-25` fails discovery and is reported as an error. 1.6.0 adds no public extension hook for custom MCP methods, notifications, or capabilities. `ExtensionAPI` is still `registerMcpServer` / `unregisterMcpServer` / `getMcpServers` and `mcp_servers_change`.

On Streamable HTTP the Beta spec requires routing headers from SEP-2243. pi-mcp 1.6.0's `StreamableHttpTransport` sets `MCP-Protocol-Version` and does not set `Mcp-Method`, `Mcp-Name`, or `Mcp-Param-*`. This package sets them on the way out: `Mcp-Method` is the JSON-RPC method on every request, and `Mcp-Name` is `params.name` for `events/poll`, `events/stream`, `events/subscribe`, and `events/unsubscribe`. A name that is not a safe plain ASCII header value is sent as `=?base64?{base64}?=`. `events/list` and `server/discover` carry no `Mcp-Name`. Annotated `inputSchema` arguments are mirrored into `Mcp-Param-{Name}` with the same encoding. A null or missing argument omits the header. A missing or mismatched header is HTTP 400 and `HeaderMismatch` (`-32020`). On that error the client calls `events/list` again and retries the request once. An event type whose annotations are not on a statically reachable string, integer, or boolean property is excluded from `events/list` on HTTP. Stdio ignores the annotations and has no such headers. The conformance drafts for this extension are [server PR #521](https://github.com/modelcontextprotocol/conformance/pull/521) and [client PR #541](https://github.com/modelcontextprotocol/conformance/pull/541).

pi-mcp 1.6.0 matches JSON-RPC response ids with strict equality. Some servers echo a numeric id as a decimal string. This package's own session maps that string back to the integer it sent. The same fix is unreleased in pi (`c717e64`) and is not in the 1.6.0 pin. This package does not patch pi's transport.

## What is supported

`events/list` returns each event type with a `delivery` array. A tool runs only when that array includes the mode. If you have not scanned yet, the tool does not know the list and lets the server accept or reject the call.

Names follow pi's MCP tools: `mcp__<server>__<tool>`, sanitized to `[A-Za-z0-9_]` and hashed down to 64 characters when needed. The tool segment starts with `events`. Dots in an event name become underscores, so `demo.tick` on server `sprite` is `mcp__sprite__events__demo_tick__poll`.

Session start registers scan and status for each enabled server. Scan registers one tool per advertised delivery mode. The server and event are not arguments.

| Tool | Method |
| --- | --- |
| `mcp__<server>__events__status` | none. Auth and the last scan. |
| `mcp__<server>__events__scan` | `server/discover`, then `events/list`. |
| `mcp__<server>__events__<event>__subscribe` | `events/subscribe`, when delivery includes `webhook`. |
| `mcp__<server>__events__<event>__unsubscribe` | `events/unsubscribe`. |
| `mcp__<server>__events__<event>__poll` | `events/poll`, when delivery includes `poll`. One request. Call again after `waitMs` (`0` when `hasMore` is true, otherwise at least 1000 ms). |
| `mcp__<server>__events__<event>__stream` | `events/stream`, when delivery includes `push`. Waits for `maxEvents` events (default 1) with no time limit. `waitMs` is only for when the user asked for a time limit. Heartbeats advance the cursor. Silence for three heartbeats ends the read. One jittered reconnect is tried. |

Webhook requests match the ChatGPT slice:

- `delivery.mode` is `"webhook"`.
- The callback URL is `https`.
- The secret is `whsec_` plus base64 of 24–64 bytes. Omit it and the tool generates one and returns it. A caller-supplied secret is still accepted.
- `cursor: null` starts from now. A later subscribe sends the cursor from the previous subscribe response.
- The same server, event name, arguments, and URL refresh the subscription. The result is stored in `<getAgentDir()>/mcp-events.json`. While pi is open, refresh runs one minute before `refreshBefore`. A subscription with no expiry is refreshed about once a day. If pi was closed past that time, the next session start sends the refresh. Session shutdown clears the timers so a reload does not schedule them twice.

## What is not supported

- This process does not listen for webhooks. `callbackResponse` verifies the signature, rejects a timestamp older than five minutes, echoes a verification challenge, dedupes `webhook-id` (last 1000) and `eventId` within one `X-MCP-Subscription-Id` when the caller keeps an inbox, and classifies `gap` and `terminated` so the caller can forward them. It is not bound to a port, and a delivery does not advance the stored cursor.
- The stored cursor does not move when events are delivered. It moves on subscribe, refresh, poll, and stream.
- Push is a bounded read, not a standing subscription. One jittered reconnect runs inside that read. `notifications/events/error` and `notifications/events/terminated` end it. There is no reconnect loop.
- Poll is not a background loop. The model calls the tool again. `waitMs` is the delay.
- `notifications/events/list_changed` is not watched. The connection closes when the tool finishes. Scan is explicit.
- No policy language between an event and an action. A later tool call still goes through normal MCP and pi authorization.
- No Server Cards, `extensionsInfo`, `signingKeys`, or `v1a` signature verification. HMAC `v1` only.
- No browser sign-in. HTTP auth is an `Authorization` header, a `/login` provider token, or the OAuth access token `/mcp` already saved in `mcp-auth.json`.

## Compliance

Checked against the Beta spec and the Final SEP. The reference client is the TypeScript SDK pull request linked from the SEP (`typescript-sdk` #3209, experimental `ext/events`). This package does not open `subscriptions/listen`, does not keep a standing stream, and does not implement Server Cards. Those are the differences that matter for interop.

| Id | Level | Item | Here |
| --- | --- | --- | --- |
| E01 | MUST | Read the extension from `capabilities.extensions["io.modelcontextprotocol/events"]` | yes, and a legacy top-level `events` key is still accepted |
| E02 | MUST | Advertise the extension with an empty object on client capabilities in `_meta` | yes |
| E03 | MUST | `Mcp-Method` on every HTTP request; `Mcp-Name` on poll, stream, subscribe, unsubscribe | yes |
| E04 | MUST | Mirror `x-mcp-header` arguments into `Mcp-Param-{Name}`; omit null and missing | yes |
| E05 | MUST | Exclude an HTTP event type whose annotations are not a reachable string, integer, or boolean | yes, with a warning |
| E06 | SHOULD | On `HeaderMismatch` (`-32020`), `events/list` again and retry once | yes |
| E07 | SHOULD | Poll floor of 1000 ms unless `hasMore` | yes (`waitMs`) |
| E08 | SHOULD | Dedupe `eventId` within one subscription | yes, inside one poll or stream result and in the webhook helper |
| E09 | SHOULD | Treat a push stream as dead after three missed heartbeats; default grant 30s | yes |
| E10 | SHOULD | Jitter before reconnecting a dropped stream | one retry inside the read, then the tool returns |
| E11 | SHOULD | Do not apply the default request timeout to `events/stream` | yes, unless the user passed `waitMs` |
| E12 | SHOULD | Refresh before TTL, and occasionally when there is no expiry | one minute early, or 24h when `refreshBefore` is null |
| E13 | MUST | Webhook secret `whsec_` and 24–64 bytes; HTTPS callback | yes; secret generated when omitted |
| E14 | MUST | Verify `webhook-signature` before processing | helper only; this process does not listen |
| E15 | SHOULD | Reject a `webhook-timestamp` older than five minutes; dedupe `webhook-id` | helper, last 1000 ids |
| E16 | MUST | Forward `gap` and `terminated`; do not forward `verification` | helper classifies them; nothing is forwarded from this process |
| E17 | SHOULD | `notifications/events/list_changed` | no; the tool connection closes |
| E18 | MAY | Server Cards / `extensionsInfo` | not implemented |

## Servers

Same places as `/mcp`:

- `<getAgentDir()>/mcp.json`. `$PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`. The directory name is `CONFIG_DIR_NAME` from the coding-agent package (`piConfig.configDir`, default `.pi`). The env var is `${APP_NAME}_CODING_AGENT_DIR`.
- `<cwd>/<CONFIG_DIR_NAME>/mcp.json` when the project is trusted.
- `pi.registerMcpServer()`, unless a file already defines that name.

A scan does not run at session startup, so it does not start a second copy of each stdio server.

## Install

This package lives in [pi-mcp-extensions](https://github.com/richardanaya/pi-mcp-extensions). From a checkout of that repo:

```bash
cd pi-mcp-events
npm install --ignore-scripts
```

Add the package path to pi's `extensions` setting (the package entry is `./src/index.ts`), or install `pi-mcp-events` from npm:

```bash
pi install npm:pi-mcp-events
```

The published package is the TypeScript sources pi loads. Version 0.1.1. It depends on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-mcp` at 1.6.0, because it constructs its own transports from pi-mcp. The peer dependency on `@earendil-works/pi-coding-agent` is the same exact pin the other packages in this repo use.

`npm publish` runs the tests through `prepublishOnly`.
