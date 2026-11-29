# paseo-acp-bridge

An [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent over stdio that exposes the agents of a [Paseo](https://paseo.sh) daemon as ACP sessions. Any ACP client (acp-tui, Zed's agent panel, JetBrains AI Chat) can then list, open, prompt and answer the permissions of the same agents that Paseo Desktop and the Paseo app show, with every client seeing the same conversation.

Status: unreleased (0.1.0 in preparation). Interfaces may change without notice.

It is a plain ACP agent to every client: nothing beyond standard ACP is needed to use it. The `_paseo/*` methods and notifications and the `_meta.paseo` fields add detail for clients that know them, and are harmless when ignored.

## Requirements

- [Bun](https://bun.sh) 1.3.14 or later: the runtime the launcher uses.
- Node 24.2 or later can run `src/main.ts` from source (Node's type stripping, no build step) as a best effort; a test runs the bridge under Node when it is on the `PATH`.
- A Paseo daemon (`@getpaseo/cli`). The bridge is built and checked against Paseo **0.18.1** (`@getpaseo/client` 0.18.1, pinned exactly); other versions may work and are not checked.
- The bridge never starts Paseo. When the daemon is not running it says so, with the command that starts it, and detects the daemon again on every request that needs it.

## Install

```sh
git clone <this repository> paseo-acp-bridge
cd paseo-acp-bridge
bun install
bun run install-cli          # writes ~/.local/bin/paseo-acp-bridge
paseo-acp-bridge --version   # paseo-acp-bridge <version> (@getpaseo/client <version>)
```

`install-cli` writes a small stub that runs this checkout's launcher, so updating the checkout (`git pull`, `bun install`) updates the command: run it again only if the checkout moves. `--dir <path>` installs elsewhere, `--force` replaces a file the script did not write, `--uninstall` removes the stub. It warns when the directory is not on your `PATH`. Linux and macOS.

## Using it from an ACP client

The bridge is an ACP agent over stdio: an `agent_servers` entry that runs `paseo-acp-bridge`. `--provider` is the Paseo provider for new sessions (for example `claude`, `codex`, `opencode`); the target is the daemon of `PASEO_HOME` or `~/.paseo` unless `--home` or `--host` says otherwise.

Zed (`settings.json`):

```json
"agent_servers": {
  "Paseo": {
    "type": "custom",
    "command": "paseo-acp-bridge",
    "args": ["--provider", "claude"]
  }
}
```

acp-tui (`config.jsonc`):

```jsonc
"agent_servers": {
  "paseo": {
    "command": "paseo-acp-bridge",
    "args": ["--provider", "claude"]
  }
}
```

then `acp-tui paseo`. A client that does not search the `PATH` needs the full path of the command. A remote daemon is reached with `--host` or `PASEO_HOST` (`PASEO_PASSWORD` for its password).

A daemon on another machine needs a workspace for each new session, since a directory on your machine means nothing there: add one entry per workspace, with `--workspace <name or path>` (a name, as Paseo lists it, or the workspace's path on the daemon's host), or choose it with the `Workspace` config option in a client that shows config options. See [Workspaces](#workspaces).

## Usage

```sh
paseo-acp-bridge [--provider <id>] [--home <dir> | --host <host>] [--workspace <name or path>] [--debug]
paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>] [--yes] [--json]
paseo-acp-bridge --version | --help
```

| Option | Meaning |
| --- | --- |
| `--provider <id>` | the Paseo provider for new sessions (also a client's `_meta.paseo.provider` on `session/new`) |
| `--home <dir>` | the daemon of this Paseo home (else `PASEO_HOME`, else `~/.paseo`) |
| `--host <host>` | the daemon at this host (else `PASEO_HOST`); a home and a host given together is an error (`TARGET_AMBIGUOUS`, exit status 2) |
| `--workspace <name or path>` | the workspace for new sessions, matched by name first, then by the workspace's path on the daemon's host; an unknown value fails the first prompt with `workspace_unavailable`, listing the daemon's workspaces |
| `--debug` | log to stderr (also `PASEO_ACP_BRIDGE_DEBUG=1`), never with a password or credential |
| `--version`, `--help` | print and exit, without connecting to any daemon |

A home's daemon is reached at the address it publishes in `<home>/paseo.pid`; `PASEO_PASSWORD` or a password in the host URI is used when set, else the home's own local credential. When the daemon is not running, `initialize` still succeeds and says so in `agentCapabilities._meta.paseo.daemon`; the session methods then fail with a message that names the daemon and the command that starts it (`_meta.paseo.daemon.startCommand` carries that command for a home target). The user runs it; the bridge detects the daemon again on the next request.

### Sessions

Each Paseo agent is one ACP session whose ID is the agent ID.

- `session/list` lists the daemon's agents that are not archived, in pages (`nextCursor`), filtered by `cwd` or by the request's `_meta.paseo.provider` when it gives one.
- `session/load` replays the whole history before it answers; `session/resume` subscribes without replaying.
- `session/new` creates nothing in Paseo: the agent appears with the first prompt, so an abandoned session leaves nothing behind. Until then the session lives on that connection only.
- Config options (model, mode, thought level, Paseo's `auto_accept`) come from the provider's discovery and are offered only where they can be set; `session/set_config_option` and `session/set_mode` set them, and changes made elsewhere arrive as `config_option_update`. The provider's slash commands arrive as `available_commands_update`.
- A prompt is answered when its own turn ends, and is refused with `turn_running` while a turn another Paseo client started is running. `session/cancel` cancels whatever turn is running on the agent, whoever started it.
- Permission requests are issued once each, with Paseo's own actions as options (an allow action Paseo marks as persistent is offered as `allow_always`); an answer given on another client withdraws the request here with `_paseo/permission_resolved` followed by `$/cancel_request`.
- Turns started anywhere are reported as `_paseo/turn`; `_paseo/providers/list` lists the daemon's providers with their models.
- When the client leaves, the bridge releases its subscriptions and leaves every agent running.

When the link to the daemon drops, the bridge sends `_paseo/connection` (`reconnecting`, then `connected`) and keeps open prompts open. After the reconnect it fetches what it missed and sends each missed update once, ends turns that ended meanwhile, withdraws permission requests answered elsewhere and issues those still open; when the daemon's history was replaced or cannot be read after the bridge's position (a restarted daemon starts a new epoch), it sends `_paseo/timeline_reset` instead, and a client should load the session again. A prompt is never sent twice: if the link dropped before the daemon confirmed it, the bridge waits for its turn when the daemon has it, and otherwise fails it with `delivery_unconfirmed`. If the daemon refuses the bridge's credentials the connection is given up (`_paseo/connection` `disconnected`, open prompts fail with `daemon_auth_failed`) and the next request connects afresh.

Errors the bridge originates use JSON-RPC code -32603 with a message that holds every detail and data of the form `{ "paseo": { "error": <kind>, "target": <daemon> } }`; the kinds are `daemon_unreachable`, `daemon_auth_failed`, `turn_running`, `turn_failed`, `delivery_unconfirmed`, `no_provider`, `session_not_found`, `session_unreadable`, `workspace_required`, `workspace_unavailable`, `config_rejected`, `session_open`, `already_imported` and `import_failed`.

### Workspaces

A Paseo daemon groups agents by workspace (a directory on its host). A target is **local** when it is a home, a host on loopback (`localhost`, `127.0.0.0/8`, `::1`), a Unix socket or pipe, or a bare port; anything else is **remote** (names are not resolved). `initialize` reports it as `_meta.paseo.daemon.remote`, and the `workspaces` extension.

- **Local target:** a new session runs in the directory the client gives (its `cwd`), or in the workspace chosen as below. The agent is created through the daemon's workspace for that directory, so each directory has one workspace rather than one per agent.
- **Remote target:** the client's `cwd` means nothing on the daemon's host, so a workspace must be chosen, by the `Workspace` config option or by `--workspace`; otherwise the first prompt fails with `workspace_required` and a message that says how. Paths are never translated: the workspace's path is the daemon host's, and is shown as it is.
- **The `Workspace` config option** (a select) lists `""` (locally "This directory (<cwd>)", remotely "No workspace chosen") and then one entry per workspace, with its path as the description. The workspace at the client's `cwd` is selected when there is one, else the one `--workspace` names, else `""`. It can be changed until the first prompt; after the session exists (and on a load) it holds only the session's own workspace, and changing it fails with `config_rejected`.
- **`--workspace <name or path>`** chooses for every new session on the connection, which suits clients that cannot show config options: use one `agent_servers` entry per workspace. It applies to a new session whose client `cwd` is not a workspace of the daemon (on a remote target, every new session); the client's `cwd`, and a workspace chosen with the `Workspace` option, come first.
- **`session/list`** on a remote target ignores the client's `cwd` and, with `--workspace`, lists that workspace's sessions.
- **`_paseo/workspaces/list`** answers `{ workspaces: [{ id, name, title?, path }] }`; a client that has listed them receives `_paseo/workspaces_changed` (`{ kind: "upsert", workspace }` or `{ kind: "remove", id }`) when the daemon adds, changes or archives one.
- A directory the daemon cannot open (missing, or unreadable) fails the first prompt with `workspace_unavailable`, before anything is created.

### Importing a session

`paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>] [--yes] [--json]` brings a session of a provider's own store (one made by running that provider's agent directly) into Paseo and prints `Imported session <id> from <provider> as Paseo agent <agent id>` (with `--json`, `{ "sessionId": ..., "check": ... }`), after which `session/load` opens the new agent with the imported history. It first checks whether the provider's program still has the session open and refuses if so (`session_open`: stop it there first); where the bridge cannot tell, it says so in the question. On a terminal it asks before importing; `--yes` skips the question, and without a terminal and without `--yes` it refuses. The same import is the extension method `_paseo/import { provider, sessionId, cwd }`, which never asks: confirming is the caller's duty. It answers `{ sessionId, check }`.

### Known limits

Paseo's provider discovery opens an empty provider session of its own: on the first discovery call of a daemon and again on every agent creation. It is closed only if the provider supports `session/close`, so a provider that keeps its sessions in a store may list the empty one. The bridge cannot prevent this; an import is clean, since it calls no discovery.

## Development

```sh
bun install
bun run test         # unit tests; the daemon tests are reported as skipped
bun run test:paseo   # the daemon tests, serially, against scratch daemons
bun run typecheck
```

The daemon tests start their own scratch daemon in a temporary `PASEO_HOME` on a port between 16700 and 16799, and never touch the default home (`~/.paseo`) or port 6767. They find the Paseo CLI through `PASEO_BIN` when it is set, else `paseo` on the `PATH`; without either they are skipped with the reason. The scratch daemon runs two fake ACP providers (`fake` and `fake2`) so no credentials are needed.

`bun test/scratch-daemon.ts start|stop|env` starts, stops or describes a scratch daemon by hand.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
