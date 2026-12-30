# Changelog

## 0.5.0

Sessions archived in Paseo can be restored, and a prompt to one no longer leaves it running where Paseo does not show it. Importing a session now always gives it a new workspace unless you name one, and the bridge is built for Paseo 0.23.

### Breaking changes

- An import with no workspace flag now gives the session a new workspace, as `--new-workspace` does, instead of the folder's existing one. By the folder alone Paseo 0.23 could restore an archived workspace with every session in it. `--workspace <name>` still joins an existing workspace. The same goes for `_paseo/import`, and the commands `import --current` prints now carry `--new-workspace`.

### Archived sessions

- A prompt to an archived session no longer leaves it running in an archived workspace, where Paseo does not show it. The session is restored first: with its workspace when nothing else would come back with it, else alone in a new workspace.
- New: `_paseo/restore` restores an archived session, alone in a new workspace or with its workspace. `_meta.paseo.archived` says whether a session is archived, and `session/list` includes archived sessions when asked with `_meta.paseo.includeArchived`.
- Importing a session that is archived in Paseo brings back that session under its own ID, where it used to be refused or restored with others.
- An import that Paseo refuses leaves no empty workspace behind.

### Paseo 0.23

- Built and tested against Paseo 0.23.0 (`@getpaseo/client` and `@getpaseo/protocol` 0.23.0, pinned exactly; was 0.20.3).
- Paseo 0.22 replaced the home's `local-credential` file with a private socket, and wants its password on every other connection, from this machine too. The bridge now connects to a home through that socket, as the Paseo CLI does, so a daemon with a password still needs no `PASEO_PASSWORD`. Where the socket cannot be opened (from a container, for example) it uses the home's address as before, and a daemon with a password then needs `PASEO_PASSWORD`, as it does with `--host`. Older daemons work as they did.
- When Paseo refuses the bridge's credentials, the message names only `PASEO_PASSWORD`.
- Paseo 0.23 sends a turn's user message before it says the turn has started. The bridge still sends `_paseo/turn` `started` first, with the right `origin`.

## 0.4.0

- The bridge now uses version 2.14.0 of the Agent Client Protocol library (it was 1.5.0). Clients see no change, except that a request sent before `initialize` is now refused with -32600 (Invalid Request); every ACP client initialises first.

## 0.3.1

- Built and tested against Paseo 0.20.3 (`@getpaseo/client` and `@getpaseo/protocol` 0.20.3, pinned exactly; was 0.18.1).
- Paseo 0.20 closes its connections on a stop without ending the running turns first, which looked like a network cut, so an open prompt waited for a daemon that might never come back. For a local daemon the bridge now reads the home's `paseo.pid` while it reconnects: once the file is gone or names another process, open prompts fail with `turn_failed`, "Paseo stopped while this turn was running", as before. A daemon reached with `--host` is still taken as cut.
- A turn whose end was missed during a lost connection, when the agent is closed after the reconnect, now ends `failed` ("Paseo closed the agent while this turn was running") and its prompt fails with `turn_failed`, where it used to resolve `end_turn`.
- Paseo 0.20 keeps an agent's history after a restart even when its provider cannot resume sessions, so no `_paseo/timeline_reset` `unreadable` is sent and a load works; a prompt to such an agent now fails with `session_unreadable` and the provider's label instead of a generic send error.

## 0.3.0

### Moving a harness's session to Paseo

- `paseo-acp-bridge import --current --provider <p>`, run inside a harness, imports nothing and needs no daemon: it finds the session's ID and directory from the harness's environment and files (Claude Code, Codex and OpenCode; Auggie names no session, so it gives the `--latest` line) and prints the command to run after exiting. `--yes` is refused with it, since importing an open session forks it.
- `paseo-acp-bridge import --latest --provider <p> [--cwd <dir>]` picks the newest session of the directory in the provider's own store that is not open (Claude Code, Codex, OpenCode and Auggie; Auggie by its git root), names it in the question and imports it as `import <session id>` does.
- The provider ID comes from Paseo's own configuration (`$PASEO_HOME/config.json`, read-only, local daemons only): a provider that extends the harness's built-in provider, or an `acp` provider running its adapter, is used in the printed command (one command per provider when there are several). When the daemon refuses a provider as unknown or disabled, the bridge shows its reason and adds `Pass --provider <x>.` with those candidates.
- The check for an open session maps such a custom provider (for example `claude-acp`) to its harness's row instead of answering `unknown`.
- `paseo-acp-bridge install-skill [--yes] [--uninstall]` installs the `move-to-paseo` skill: `~/.agents/skills/move-to-paseo/SKILL.md`, Codex's user-only policy beside it, and a link from Claude Code's skills directory when it exists. It lists its actions and asks first, never overwrites a file or link it did not write, and `--uninstall` undoes it. Nothing installs it automatically.
- The `move-to-paseo` skill (`/move-to-paseo` in Claude Code and OpenCode, `$move-to-paseo` in Codex, `skill:move-to-paseo` in Auggie) runs `import --current` and shows its output; it never imports.
- `import` takes `--new-workspace` (a new workspace in the import directory, where Paseo would otherwise use the directory's existing one) or `--workspace <name, title or host path>` (join an existing workspace of that directory, as Paseo allows nothing else; unknown, ambiguous or of another directory is refused before anything is imported). The two are mutually exclusive, both work with `--latest`, and `--current` carries them into the commands it prints, or suggests them when neither is given. `_paseo/import` accepts `newWorkspace` or `workspaceId`.
- The README has a section "Moving a session to Paseo" with the skill, the steps without it, and a note for each harness.

### Fixes

- The checks for an open Claude Code or Codex session answer `unknown`, naming what is missing, instead of `not_open` when the session's files are not on the machine the bridge runs on (a harness in a container without a shared configuration directory, or on another machine), so such a session is no longer imported as if it had ended.
- The check for an open Codex session no longer answers `not_open` for a live thread on btrfs, where `stat` reports the subvolume's device and `/proc/locks` the filesystem's. When only the inode matches, the holder is confirmed by its open descriptor on the lock file, and the answer is `unknown` (with the reason) when that cannot be read.

## 0.2.1

- Releases are published to npm from GitHub Actions (the `publish` workflow, started by hand from the release tag) through npm's trusted publishing, with provenance and no stored token.

## 0.2.0

### Install

- Published to npm as `paseo-acp-bridge`: `bun add -g paseo-acp-bridge` or `npm install -g paseo-acp-bridge` (Bun is needed at run time; Linux and macOS, not Windows). The package holds `bin/`, `src/`, the README, this changelog, `LICENSE` and `NOTICE`, and no tests or scripts. The launcher resolves its real path, so it runs from the symbolic link a global install creates.
- `bunx paseo-acp-bridge@<version>` works as an ACP client's command, with no install.
- The README gives the install lines, the `bunx` entry and a walkthrough for moving a session from another ACP client with `paseo-acp-bridge import`.
- A package test packs the bridge, checks the file list, installs it into a scratch prefix and runs `--version`, and runs `--help` through `bunx`.

## 0.1.0

First version. An ACP agent over stdio that exposes the agents of a Paseo daemon as ACP sessions, built and checked against Paseo 0.18.1 (`@getpaseo/client` 0.18.1, pinned exactly).

### Install and command line

- `bun run install-cli` writes a `paseo-acp-bridge` command (default `~/.local/bin`, or `--dir`) that runs the checkout's launcher, so updating the checkout needs no reinstall; `--force` and `--uninstall`.
- `--version` prints the bridge and client versions, `--help` lists the options and the `import` subcommand, both without connecting to a daemon. Options: `--provider`, `--home`, `--host`, `--workspace`, `--debug`.
- Bun is the runtime; Node 24.2 or later can run `src/main.ts` from source as a best effort.

### Fixes

- The `config_option_update` sent after a first prompt keeps the `Workspace` option: until the created workspace's ID is known it holds the new-workspace entry the session was created with.

### The daemon

- The daemon target follows the Paseo CLI (`--home`, `--host`, `PASEO_HOME`, `PASEO_HOST`, else `~/.paseo`), the endpoint comes from `paseo.pid`, and credentials from `PASEO_PASSWORD`, the host URI or the home's local credential.
- The bridge never starts Paseo. Detection is by connecting, and repeats on every request that needs the daemon, also while the SDK reconnects. `initialize` carries the daemon's state and, for a home target, `startCommand`; the `daemon_unreachable` message names the same command. When Paseo Desktop is installed and the target is the default local home, `initialize` also carries `desktop: true` and the message adds `, or open Paseo Desktop`.
- `_paseo/connection` reports `reconnecting`, `connected` and `disconnected`. When the SDK gives up after a refused password, open prompts fail with `daemon_auth_failed` and the next request connects afresh and binds the sessions again.
- Errors carry only `{ paseo: { error, target? } }` as data, with every detail in the message.

### Sessions

- `session/list` (paged, filtered by `cwd` and provider), `session/load` with complete backfill, `session/resume`, `session/prompt` answered on its own turn's end and refused with `turn_running` while another client's turn runs, `session/cancel` for any running turn, and detach when the client leaves.
- `session/new` creates the agent with the first prompt, so an abandoned session leaves nothing in Paseo.
- The `Provider` config option on a new session: Paseo's available providers by label, defaulting to `_meta.paseo.provider` or `--provider` (else none, and the first prompt fails with `no_provider`), settable until the first prompt, rebuilding the model, mode and thought level options for the chosen provider; a created, loaded or resumed session reports only its own provider. One client entry without `--provider` therefore covers every provider.
- Config options (model, mode, thought level, `auto_accept`) from the provider's discovery, offered only where settable, with `session/set_config_option`, `session/set_mode` and `config_option_update`; `available_commands_update`; `_paseo/providers/list`.
- Gap recovery after a reconnect, `_paseo/timeline_reset` when the daemon's history was replaced or cannot be read, and `session_not_found` and `session_unreadable` with readable messages.
- `_paseo/turn`, `_paseo/permission_resolved` and `_meta.paseo` on sessions, all optional for a client.

### Permissions

- Each Paseo request is issued once, with Paseo's own actions as options and the exact action ID sent back; first answer wins, the other client's request is withdrawn. An allow action Paseo marks as persistent is offered as `allow_always`; none is invented. Open requests are issued after a load or resume has answered.

### Import

- `paseo-acp-bridge import <session id> --provider <p> [--cwd <dir>] [--yes] [--json]` and `_paseo/import`: an open-session check, then Paseo imports the session and the command prints `Imported session <id> from <provider> as Paseo agent <agent id>` (`--json` prints the ID and the check); errors `session_open`, `already_imported` and `import_failed`.

### Workspaces

- Targets are local (a home, loopback, a Unix socket or pipe) or remote; `initialize` reports `daemon.remote` and the `workspaces` extension. A new session on a local target runs in the client's directory, created through that directory's single workspace.
- On a remote target a workspace is chosen with the `Workspace` config option (settable until the first prompt) or `--workspace <name or path>`, else the first prompt fails with `workspace_required`; an unknown or unusable choice or directory fails with `workspace_unavailable`. Paths are never translated.
- `_paseo/workspaces/list` and `_paseo/workspaces_changed`, each workspace with its `kind`, `status`, `activityAt` and `project` (`id`, `name`, `root`); on a remote target the `Workspace` option also offers `New workspace in <project root>`; `session/list` on a remote target lists by workspace, not by the client's directory.
