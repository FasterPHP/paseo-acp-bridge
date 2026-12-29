# paseo-acp-bridge

An [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent over stdio that exposes the agents of a [Paseo](https://paseo.sh) daemon as ACP sessions. Any ACP client (acp-tui, Zed's agent panel, JetBrains AI Chat) can then list, open, prompt and answer the permissions of the same agents that Paseo Desktop and the Paseo app show, with every client seeing the same conversation.

Status: 0.1.0 released; 0.2.0 (the npm package) in preparation. Interfaces may change without notice.

It is a plain ACP agent to every client: nothing beyond standard ACP is needed to use it. The `_paseo/*` methods and notifications and the `_meta.paseo` fields add detail for clients that know them, and are harmless when ignored.

## Requirements

- [Bun](https://bun.sh) 1.3.14 or later: the runtime the launcher uses, also when the package is installed with npm.
- Linux or macOS. Windows is not supported: the launcher is a POSIX `sh` script.
- Node 24.2 or later can run `src/main.ts` from source (Node's type stripping, no build step) as a best effort; a test runs the bridge under Node when it is on the `PATH`.
- A Paseo daemon (`@getpaseo/cli`). The bridge is built and checked against Paseo **0.23.0** (`@getpaseo/client` 0.23.0, pinned exactly); other versions may work and are not checked.
- The bridge never starts Paseo. When the daemon is not running it says so, with the command that starts it, and detects the daemon again on every request that needs it.

## Install

From npm (Bun must be installed, since the command runs under it):

```sh
bun add -g paseo-acp-bridge
# or
npm install -g paseo-acp-bridge

paseo-acp-bridge --version   # paseo-acp-bridge <version> (@getpaseo/client <version>)
```

Update with the same command. An ACP client can also run the bridge without installing it, through `bunx paseo-acp-bridge@<version>` (see below); pin the version, so a client never runs a release you have not chosen.

Or from a checkout:

```sh
git clone https://github.com/FasterPHP/paseo-acp-bridge
cd paseo-acp-bridge
bun install
bun run install-cli          # writes ~/.local/bin/paseo-acp-bridge
paseo-acp-bridge --version
```

`install-cli` writes a small stub that runs this checkout's launcher, so updating the checkout (`git pull`, `bun install`) updates the command: run it again only if the checkout moves. `--dir <path>` installs elsewhere, `--force` replaces a file the script did not write, `--uninstall` removes the stub. It warns when the directory is not on your `PATH`. Linux and macOS.

## Using it from an ACP client

The bridge is an ACP agent over stdio: an `agent_servers` entry that runs `paseo-acp-bridge`. `--provider` is the default Paseo provider for new sessions (for example `claude`, `codex`, `opencode`); without it, a client that shows config options chooses one with the `Provider` option, so one entry covers every provider. The target is the daemon of `PASEO_HOME` or `~/.paseo` unless `--home` or `--host` says otherwise.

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

then `acp-tui paseo`. Without an installed command, a client can start the bridge through Bun, for example in Zed (and in the same way in JetBrains' ACP configuration, with its command and arguments fields):

```json
"agent_servers": {
  "Paseo": {
    "type": "custom",
    "command": "bunx",
    "args": ["paseo-acp-bridge@0.2.0", "--provider", "claude"]
  }
}
```

A client that does not search the `PATH` needs the full path of the command (`bunx` included). A remote daemon is reached with `--host` or `PASEO_HOST` (`PASEO_PASSWORD` for its password, which Paseo 0.22 and later wants from `--host` on this machine too).

A daemon on another machine needs a folder for each new session, since a directory on your machine means nothing there: add one entry per folder, with `--workspace <name or path>` (a workspace's name or title, as Paseo lists it, or its path on the daemon's host), or choose it with the `Workspace` config option in a client that shows config options. See [Workspaces](#workspaces).

## Usage

```sh
paseo-acp-bridge [--provider <id>] [--home <dir> | --host <host>] [--workspace <name or path>] [--workspaces all|folder] [--debug]
paseo-acp-bridge import <session id> | --current | --latest --provider <p> [--cwd <dir>] [--new-workspace | --workspace <name>] [--yes] [--json]
paseo-acp-bridge install-skill [--yes] [--uninstall] [--json]
paseo-acp-bridge --version | --help
```

| Option | Meaning |
| --- | --- |
| `--provider <id>` | the default Paseo provider for new sessions, selected in the `Provider` option (a client's `_meta.paseo.provider` on `session/new` comes first) |
| `--home <dir>` | the daemon of this Paseo home (else `PASEO_HOME`, else `~/.paseo`) |
| `--host <host>` | the daemon at this host (else `PASEO_HOST`); a home and a host given together is an error (`TARGET_AMBIGUOUS`, exit status 2) |
| `--workspace <name or path>` | the folder for new sessions' workspaces: a workspace's name, title or path on the daemon's host (its path is the folder); each new session gets a new workspace there. Locally the client's folder comes first and this serves only where the bridge cannot read it; on a remote target it serves every new session. An unknown value fails the first prompt with `workspace_unavailable`, listing the daemon's workspaces |
| `--workspaces all\|folder` | which existing workspaces the `Workspace` option offers to join: `folder` (the default) lists those whose path is the client's folder, `all` every workspace on the daemon (on a remote target the list is always all) |
| `--debug` | log to stderr (also `PASEO_ACP_BRIDGE_DEBUG=1`), never with a password or credential |
| `--version`, `--help` | print and exit, without connecting to any daemon |

A home's daemon is reached through the private socket it publishes in `<home>/paseo.pid` (Paseo 0.22 and later), which needs no password even when the daemon has one; when there is no such socket or it cannot be opened (from a container, say), at the address published beside it. At an address, `PASEO_PASSWORD` or a password in the host URI is used when set, else the local credential a home of an older Paseo keeps. When the daemon is not running, `initialize` still succeeds and says so in `agentCapabilities._meta.paseo.daemon`; the session methods then fail with a message that names the daemon and the command that starts it (`_meta.paseo.daemon.startCommand` carries that command for a home target). `_meta.paseo.daemon.desktop` is `true` when the target is the default local home and Paseo Desktop is installed (macOS: `/Applications/Paseo.app` or `~/Applications/Paseo.app`; Linux: a `paseo-desktop` program on the `PATH` or a `paseo*.desktop` file in an `applications` directory); the message then ends with `, or open Paseo Desktop`. The user runs it; the bridge detects the daemon again on the next request.

### Sessions

Each Paseo agent is one ACP session whose ID is the agent ID.

- `session/list` lists the daemon's agents that are not archived, in pages (`nextCursor`), filtered by `cwd` or by the request's `_meta.paseo.provider` when it gives one.
- Archived agents are listed only when the request's `_meta.paseo.includeArchived` is `true`, each with `_meta.paseo.archived` (see [Archived sessions](#archived-sessions)).
- `session/load` replays the whole history before it answers; `session/resume` subscribes without replaying.
- `session/new` creates nothing in Paseo: the agent appears with the first prompt, so an abandoned session leaves nothing behind. Until then the session lives on that connection only.
- **The `Provider` config option** (a select, ID `provider`) lists the daemon's available providers by Paseo's labels, with `_meta.paseo.provider` or `--provider` selected, else `No provider chosen` (and the first prompt then fails with `no_provider`). It can be changed until the first prompt; a change rebuilds the model, mode and thought level options from that provider's discovery, with its defaults, and sends them as `config_option_update`. Once the session exists (and on a load or resume) it holds only the session's own provider, and changing it fails with `config_rejected`.
- Config options (model, mode, thought level, Paseo's `auto_accept`) come from the provider's discovery and are offered only where they can be set; `session/set_config_option` and `session/set_mode` set them, and changes made elsewhere arrive as `config_option_update`. The provider's slash commands arrive as `available_commands_update`.
- A prompt is answered when its own turn ends, and is refused with `turn_running` while a turn another Paseo client started is running. `session/cancel` cancels whatever turn is running on the agent, whoever started it.
- Permission requests are issued once each, with Paseo's own actions as options (an allow action Paseo marks as persistent is offered as `allow_always`); an answer given on another client withdraws the request here with `_paseo/permission_resolved` followed by `$/cancel_request`.
- Turns started anywhere are reported as `_paseo/turn`; `_paseo/providers/list` lists the daemon's providers with their models.
- When the client leaves, the bridge releases its subscriptions and leaves every agent running.

When the link to the daemon drops, the bridge sends `_paseo/connection` (`reconnecting`, then `connected`) and keeps open prompts open, unless the daemon has stopped: for a local daemon (a home, not `--host`) the bridge reads the home's `paseo.pid` while it reconnects, and once that file is gone or names another process it fails open prompts with `turn_failed` ("Paseo stopped while this turn was running"). A remote daemon cannot be told apart from a cut, so its prompts stay open; a turn found cut off after the reconnect (the agent closed) fails with `turn_failed` then. After the reconnect it fetches what it missed and sends each missed update once, ends turns that ended meanwhile, withdraws permission requests answered elsewhere and issues those still open; when the daemon's history was replaced or cannot be read after the bridge's position (a restarted daemon starts a new epoch), it sends `_paseo/timeline_reset` instead, and a client should load the session again. An agent whose provider cannot resume sessions keeps its history after a restart, but a prompt to it fails with `session_unreadable`. A prompt is never sent twice: if the link dropped before the daemon confirmed it, the bridge waits for its turn when the daemon has it, and otherwise fails it with `delivery_unconfirmed`. If the daemon refuses the bridge's credentials the connection is given up (`_paseo/connection` `disconnected`, open prompts fail with `daemon_auth_failed`) and the next request connects afresh.

Errors the bridge originates use JSON-RPC code -32603 with a message that holds every detail and data of the form `{ "paseo": { "error": <kind>, "target": <daemon> } }`; the kinds are `daemon_unreachable`, `daemon_auth_failed`, `turn_running`, `turn_failed`, `delivery_unconfirmed`, `no_provider`, `session_not_found`, `session_unreadable`, `workspace_required`, `workspace_unavailable`, `config_rejected`, `session_open`, `already_imported` and `import_failed`, `restore_failed`.

### Archived sessions

Paseo archives agents and workspaces; archiving a workspace archives the agents in it, and restoring it brings all of those back.

- **Loading** or resuming an archived session shows its history and leaves it archived. `_meta.paseo.archived` is `{ agent, workspace }`, each its archive time or null; on a load or resume it also has `others` (how many other sessions restoring the workspace would bring back) and `restorable` (whether Paseo can restore the workspace) when the workspace is archived, and `providerSession` (the provider's own session ID) on a local target.
- **A prompt** to an archived session restores it first: with its workspace when no other session would come back with it, else alone in a new workspace of the same folder. If that fails, the prompt fails with `restore_failed` and nothing is sent.
- **`_paseo/restore`** `{ sessionId, placement? }` restores it without a prompt: `placement` is `workspace` (its workspace, with every session archived with it) or `new` (this session alone, in a new workspace), and without one the rule above applies. A session whose workspace is not archived always returns to that workspace. It keeps its session ID and history. The answer is `{ _meta: { paseo }, othersRestored }`. The extension is listed as `restore`.

### Workspaces

A Paseo daemon groups agents by workspace (a directory on its host). A target is **local** when it is a home, a host on loopback (`localhost`, `127.0.0.0/8`, `::1`), a Unix socket or pipe, or a bare port; anything else is **remote** (names are not resolved). `initialize` reports it as `_meta.paseo.daemon.remote`, and the `workspaces` extension.

- **New sessions get their own workspace**, as chats do in Paseo Desktop: the first prompt creates the agent with its `cwd` and no workspace, so the daemon makes a new workspace for it, titles it from the prompt and later from a generated title. Never a worktree or branch (a git repository's folder gets none), so several workspaces on one folder are normal; archiving a chat's workspace archives that chat only.
- **Local target:** a new session's folder is the client's `cwd`, or a folder chosen as below. The bridge checks it can read the folder before creating anything.
- **Remote target:** the client's `cwd` means nothing on the daemon's host, so a folder must be chosen, by the `Workspace` config option or by `--workspace`; otherwise the first prompt fails with `workspace_required` and a message that says how. Paths are never translated: a workspace's path is the daemon host's, and is shown as it is.
- **The `Workspace` config option** (a select), before the first prompt. Locally: `New workspace in <the client's folder>` (the default), then the existing workspaces to join as a tab, each by its title (else name) with its path as the description; by default only those whose path is the client's folder, with `--workspaces all` every workspace on the daemon. Remotely: `No workspace chosen` (selected unless `--workspace` names a folder), then `New workspace in <path>` for each distinct workspace path and each distinct project root path on the daemon (only the `--workspace` folder when that is given, since it serves every new session), then every workspace to join. It can be changed until the first prompt; after the session exists (and on a load) it holds only the session's own workspace, and changing it fails with `config_rejected`.
- **`--workspace <name or path>`** names a folder for every new session on the connection, which suits clients that cannot show config options: use one `agent_servers` entry per folder. It is matched against the daemon's workspaces (name, then title, then path) and the match's path is used. Locally the client's `cwd` always comes first and `--workspace` serves only when the bridge cannot read that folder (a client in a container, say); on a remote target it serves every new session. A choice in the `Workspace` option comes before both.
- **`session/list`** on a remote target ignores the client's `cwd` and, with `--workspace`, lists the sessions of every workspace at that folder's path.
- **`_paseo/workspaces/list`** answers `{ workspaces: [{ id, name, title?, path, kind, status, activityAt, project: { id, name, root } }] }` (`kind`, `status` and `activityAt` as Paseo gives them, null when absent; `project.name` is the project's custom name when set, else its display name; `root` is its root path); a client that has listed them receives `_paseo/workspaces_changed` (`{ kind: "upsert", workspace }` or `{ kind: "remove", id }`) when the daemon adds, changes or archives one.
- A directory the daemon cannot open (missing, or unreadable) fails the first prompt with `workspace_unavailable`, before anything is created.

### Importing a session

`paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>] [--yes] [--json]` (or `--latest` or `--current` in place of the ID, see [Moving a session to Paseo](#moving-a-session-to-paseo)) brings a session of a provider's own store (one made by running that provider's agent directly) into Paseo and prints `Imported session <id> from <provider> as Paseo agent <agent id>` (with `--json`, `{ "sessionId": ..., "check": ... }`), after which `session/load` opens the new agent with the imported history. It first checks whether the provider's program still has the session open and refuses if so (`session_open`: stop it there first); where the bridge cannot tell, it says so in the question. On a terminal it asks before importing; `--yes` skips the question, and without a terminal and without `--yes` it refuses. The same import is the extension method `_paseo/import { provider, sessionId, cwd }`, which never asks: confirming is the caller's duty. It answers `{ sessionId, check }`.

#### Moving a session from another ACP client

(For a harness run directly in its own terminal, see [Moving a session to Paseo](#moving-a-session-to-paseo), which also describes `import --latest` and the `move-to-paseo` skill.)

To carry on in Paseo a session you started directly with an ACP client (Zed, JetBrains, acp-tui running the harness itself):

1. End the session in that client: close its thread or terminal, so the provider's program no longer has it open (the import refuses with `session_open` otherwise). In Zed, close the agent thread.
2. Run `paseo-acp-bridge import <session id> --provider <p>`, for example `--provider claude` or `--provider codex`, from the session's folder (or with `--cwd <dir>`). Answer the question, or pass `--yes`.
3. In the client, open the session from the bridge's entry (`Paseo` in the examples above): it appears in the session list with its history, ready to continue, and Paseo Desktop and the app show it too.

### Moving a session to Paseo

To carry on in Paseo a session you started by running a harness directly (Claude Code, Codex, OpenCode or Auggie in its own terminal UI), end it there and import it. The bridge can print the exact command for you from inside the harness, through a skill, or you can type it yourself. (For a session started in an ACP client such as Zed or JetBrains, see the walkthrough above.)

The import is never automatic: the skill only prints a command, and you run it after the harness has exited. Importing a session that is still open forks it, so the bridge refuses where it can tell (`session_open`), and the skill never runs the import itself.

#### The `move-to-paseo` skill

```sh
paseo-acp-bridge install-skill [--yes] [--uninstall] [--json]
```

`install-skill` is opt-in: neither the npm install nor `install-cli` runs it. It lists what it will do and asks `Install the move-to-paseo skill? [y/N]` (`--yes` skips the question; without a terminal and without `--yes` it refuses and changes nothing). It writes:

- `~/.agents/skills/move-to-paseo/SKILL.md`, which Codex, OpenCode and Auggie read themselves;
- `~/.agents/skills/move-to-paseo/agents/openai.yaml`, which makes the skill user-only in Codex (`allow_implicit_invocation: false`);
- a symbolic link `move-to-paseo` in `skills/` inside Claude Code's configuration directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`), because Claude Code does not read `~/.agents/skills`. There is no link when that directory does not exist.

It never changes or removes a file or link it did not write (it recognises its own files by a marker comment, and its link by where it points); such a path is reported as skipped. Running it again after an upgrade refreshes the skill's text. `install-skill --uninstall` removes its own links and files after the same question, and nothing else.

The skill runs one command, `paseo-acp-bridge import --current --provider <provider>`, and shows its output. That prints the session's ID and directory where the harness's environment gives them, and the command to run after exiting, for example:

```text
To move this Claude Code session to Paseo:
  1. Exit Claude Code.
  2. In a terminal, run:
     paseo-acp-bridge import 0b6c...e1 --provider claude --cwd /home/me/project --new-workspace
     (or, from /home/me/project: paseo-acp-bridge import --latest --provider claude --new-workspace)
Add --workspace <name> to join another of this folder's workspaces instead.
It then shows in Paseo Desktop, on the phone, and in any ACP client through paseo-acp-bridge (acp-tui -r).
Do not run the import before exiting: importing an open session forks it.
```

`--current` connects to nothing and needs no daemon, so it works inside a harness's sandbox. It accepts no `--yes`.

#### Without the skill

Exit the harness first, so it no longer has the session open, then run one of:

```sh
paseo-acp-bridge import --latest --provider <p>      # in the session's directory
paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>]
```

`--latest` picks the newest session of the directory (`--cwd`, else the current directory) in the provider's own store that is not open, names it in the question (its ID, when it was last active and the start of its first prompt) and imports it after you confirm; with `--yes` it does not ask. It reads only the provider's own files. Where it finds no session it says so and asks for an ID. Either form then offers the same question as `import <session id>`.

**Which workspace.** The imported session gets a new workspace in the import directory (after `--cwd`, or the git root for Auggie), so nothing already in Paseo is touched; `--new-workspace` says so explicitly. `--workspace <name>` joins an existing workspace of that same directory (Paseo refuses one of another folder, and the bridge says so first), matched by name, then title, then host path as the bridge's own `--workspace` option does (a name that matches none or several is refused before anything is imported). The two cannot be combined, and both work with `--latest`. `--current` carries whichever you give into the commands it prints, and with neither they carry `--new-workspace` and a line says how to join another workspace. The extension method `_paseo/import` takes the same choice as `newWorkspace: true` (also the default) or `workspaceId: "<id>"`. A session that is archived in Paseo comes back alone, under its own ID, in that workspace; the others archived with it stay archived.

After the import the session is a Paseo agent with the imported history (with its own new agent ID): it shows in Paseo Desktop, in the phone app and, through the bridge, in any ACP client's session list.

#### Per harness

**Claude Code.** Type `/move-to-paseo`. Without the skill, exit Claude Code (`/exit` or Ctrl+D), then `paseo-acp-bridge import --latest --provider claude` in the session's directory, or `import <id> --provider claude` with the session's ID (`/status`, or Claude Code's resume list). Only you can start the skill: it is set so that Claude Code's model cannot run it on its own.

**Codex.** Type `$move-to-paseo` (Codex names skills with `$`). Without the skill, exit Codex, then `import --latest --provider codex` in the session's directory, or `import <thread id> --provider codex`; the thread ID is the session ID Codex shows when it starts and when you resume.

**OpenCode.** OpenCode's own terminal UI (2.4.5) lists no skills in its slash menu (`/move-to-paseo` gives "No matching commands"), so ask the model in plain words to use the move-to-paseo skill; in ACP clients OpenCode lists skills as commands. Without the skill, exit OpenCode, then `import --latest --provider opencode`, or `import ses_... --provider opencode` with the session's ID. OpenCode 2 keeps a background service that holds the session after the terminal UI closes: make sure the session is not still in use (stop the service, or the import may fork a session OpenCode still has open); the bridge cannot always tell. With Paseo 0.19.3 an imported OpenCode session appears in Paseo under its own title but shows none of its earlier messages, so the conversation carries on without its history on screen.

**Auggie.** Type `/` and pick `skill:move-to-paseo` from the list (typing `skill:move` alone shows nothing in Auggie 1.2.3). Auggie also reads `~/.claude/skills`, so with the Claude Code link it reports `move-to-paseo` under "Skill conflicts" at start-up, as it does for any skill in both places; this is harmless. Auggie's environment does not name the session, so the skill's output is the `--latest` line, never an ID. Two things are needed for the import. Paseo must have a provider named `auggie` that runs the installed Auggie (its own catalogue pins an older version), for example this in `~/.paseo/config.json`, applied with `paseo reload`:

```json
{ "agents": { "providers": { "auggie": { "extends": "acp", "label": "Auggie", "command": ["auggie", "--acp"] } } } }
```

And Auggie keys its sessions by the git root of the directory it was started in (else by the directory), so the import needs that root as its directory: `--latest` finds and passes it, and the printed command names it. If you type an ID yourself, pass the root as `--cwd`. Without the skill: exit Auggie, then `paseo-acp-bridge import --latest --provider auggie` from inside the repository.

**Any other harness.** The skill, `--current` and `--latest` know the four above only. For another harness whose sessions Paseo can import, exit it and run `paseo-acp-bridge import <session id> --provider <its Paseo provider ID> --cwd <dir>` with the ID and directory the harness shows. Where Paseo cannot import a harness's sessions, `--current` says so and gives the alternative, instead of steps.

#### Custom providers and the provider ID

Paseo may run a harness under another provider ID than its standard one: a provider that `extends` `claude`, or an `acp` provider running the harness's ACP adapter (`claude-agent-acp`, `codex-acp`, `auggie --acp`, `opencode acp`). `--current` reads Paseo's own configuration (`$PASEO_HOME/config.json`, else `~/.paseo/config.json`, read-only, and only for a local daemon) to pick the provider ID the printed command should use: with one candidate it uses it, with several it prints one command per provider, custom providers first in the configuration's order (headed `[<id>: <label>]`, or `[<id>]` with no label) and the built-in one last (`[claude: built in, if installed where Paseo runs]`, or `[claude: built in]` when the configuration names it), each followed by its `--latest` alternative, and with none (or a remote daemon) it uses the standard ID. The same reading lets `import` treat such a provider as its harness when it checks whether a session is open. If you name a provider the daemon does not have or has disabled, the daemon's own error lists what is configured, and the bridge adds `Pass --provider <x>.` with the candidates.

#### Harnesses run in a container

If a harness runs inside a container (a wrapper script, a development container), closing the terminal tab may leave the harness, and so the session, still open inside the container, and the bridge on the host cannot see it. Exit the harness itself (`/exit` or Ctrl+D) and wait for it to finish before importing. The bridge reads the harness's own files (for `--latest` and the open-session check) where the bridge runs. When the harness keeps its sessions inside the container and the bridge runs on the host, `--latest` finds nothing there and the check cannot tell whether the session is open, so use the command `/move-to-paseo` prints, which names the session's ID and needs only the daemon; Paseo's provider must then see the same store as the harness (for example, Paseo runs that harness in the same container).

#### Paseo's own `paseo-handoff` skill

Paseo's `paseo-handoff` skill hands a task to another Paseo agent and needs Paseo's MCP tools, which a harness run directly does not have. It is not a way to move a direct session; use the steps above.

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
