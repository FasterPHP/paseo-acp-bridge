# paseo-acp-bridge

An [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent over stdio that exposes the agents of a [Paseo](https://paseo.sh) daemon as ACP sessions. Any ACP client (acp-tui, Zed's agent panel, JetBrains AI Chat) can then list, open, prompt and answer the permissions of the same agents that Paseo Desktop and the Paseo app show, with every client seeing the same conversation.

Status: an early skeleton, not yet released. Interfaces may change without notice.

## Requirements

- [Bun](https://bun.sh) 1.3.14 or later.
- A Paseo daemon (`@getpaseo/cli`), for real use and for the opt-in daemon tests.

## Usage

```sh
bin/paseo-acp-bridge [--provider <id>] [--home <dir> | --host <host>] [--debug]
```

The daemon is chosen as the Paseo CLI chooses it: `--home` or `--host`, else `PASEO_HOME` or `PASEO_HOST`, else `~/.paseo`; a home and a host given together is an error (`TARGET_AMBIGUOUS`, exit status 2). A home's daemon is reached at the address it publishes in `<home>/paseo.pid`. When the daemon is not running, `initialize` still succeeds and says so in `agentCapabilities._meta.paseo.daemon`; the session methods then fail with a message that names the daemon and the command that starts it, and `_meta.paseo.daemon.startCommand` carries that command for a home target. The bridge never starts the daemon: the user runs the command, and the bridge detects the daemon again on every request that needs it. `--debug` (or `PASEO_ACP_BRIDGE_DEBUG=1`) logs to stderr, never with a password or credential.

Each Paseo agent is one ACP session whose ID is the agent ID. `session/list` lists the daemon's agents that are not archived (filtered by `cwd` when the request gives one); `session/load` replays the whole history before it answers; `session/resume` subscribes without replaying; `session/new` creates an agent with `--provider` (or `_meta.paseo.provider`). A prompt is answered when its own turn ends, and is refused with `turn_running` while a turn another Paseo client started is running. Turns started anywhere are reported as `_paseo/turn`, and a permission answered on another client is withdrawn with `_paseo/permission_resolved` followed by `$/cancel_request`. Every `_paseo/*` notification and `_meta.paseo` field is optional for a client. When the client leaves, the bridge releases its subscriptions and leaves every agent running.

When the link to the daemon drops, the bridge sends `_paseo/connection` (`reconnecting`, then `connected`) and keeps open prompts open. After the reconnect it fetches what it missed and sends each missed update once, ends turns that ended meanwhile, withdraws permission requests answered elsewhere and issues those still open; when the daemon's history was replaced or cannot be read after the bridge's position (a restarted daemon starts a new epoch), it sends `_paseo/timeline_reset` instead, and a client should load the session again. A prompt is never sent twice: if the link dropped before the daemon confirmed it, the bridge waits for its turn when the daemon has it, and otherwise fails it with `delivery_unconfirmed`.

### Importing a session

`paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>] [--yes] [--json]` brings a session of a provider's own store (one made by running that provider's agent directly) into Paseo and prints the new session's ID, which `session/load` then opens with the imported history. It first checks whether the provider's program still has the session open and refuses if so (`session_open`: stop it there first); where the bridge cannot tell, it says so in the question. On a terminal it asks before importing; `--yes` skips the question, and without a terminal and without `--yes` it refuses. The same import is the extension method `_paseo/import { provider, sessionId, cwd }`, which never asks: confirming is the caller's duty. It answers `{ sessionId, check }`.

### Known limits

Paseo's provider discovery opens an empty provider session of its own: on the first discovery call of a daemon and again on every agent creation. It is closed only if the provider supports `session/close`, so a provider that keeps its sessions in a store may list the empty one. The bridge cannot prevent this; an import is clean, since it calls no discovery.

## Development

```sh
bun install
bun run test         # unit tests; the daemon tests are reported as skipped
bun run test:paseo   # the daemon tests, serially, against a scratch daemon
bun run typecheck
```

The daemon tests start their own scratch daemon in a temporary `PASEO_HOME` on a port between 16700 and 16799, and never touch the default home (`~/.paseo`) or port 6767. They find the Paseo CLI through `PASEO_BIN` when it is set, else `paseo` on the `PATH`; without either they are skipped with the reason.

`bun test/scratch-daemon.ts start|stop|env` starts, stops or describes a scratch daemon by hand.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
