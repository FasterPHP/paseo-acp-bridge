# paseo-acp-bridge

An ACP agent over stdio, in TypeScript on Bun, that exposes the agents of a Paseo daemon as ACP sessions. It is a client of the Paseo daemon through `@getpaseo/client` (pinned exactly) and an ACP agent through `@agentclientprotocol/sdk` (pinned exactly).

## Layout

- `src/`: the bridge. `src/paseo-adapter.ts` is the only module that imports `@getpaseo/client/internal/*` or `@getpaseo/client/node`; a test checks this.
  - `src/main.ts`: options (`--provider`, `--home`, `--host`, `--workspace`, `--debug`), the `import` subcommand, `--version` and `--help`, target choice, start-up; `src/agent.ts`: the ACP agent (`initialize`, the daemon check, `_paseo/connection`); `src/sessions.ts`: the `SessionHandler` interface the session methods implement; `src/session-handler.ts`: the session methods (list, new, load, resume, prompt, cancel, detach); `src/bridged-session.ts`: one agent as one session (subscription, backfill, the turn rule, permissions, gap recovery after a reconnect and the delivery check); `src/timeline.ts` and `src/timeline-sync.ts`: the timeline mapping and the cursor; `src/permissions.ts`: the permission mapping; `src/daemon.ts`: detection, the live connection and its state, the start command it names (never run); `src/config-options.ts`: config options from discovery; `src/import/`: the open-session check table and the import; `src/target.ts`: precedence, `paseo.pid`, credentials; `src/errors.ts`: errors with `data.paseo.error`; `src/log.ts`: the debug log and redaction.
  - `src/` must run under Node's type stripping (Node 24.2 or later) as well as Bun: no TypeScript parameter properties, enums or namespaces, and no Bun APIs (a test runs `src/main.ts` under `node` when it is on the `PATH`).
- `bin/paseo-acp-bridge`: the `sh` launcher. `scripts/install-cli.ts`: `bun run install-cli`.
- `test/`: unit tests (`*.test.ts`) and daemon tests (`*.paseo.test.ts`), with the shared tools: `preload.ts`, `scratch-daemon.ts`, `fake-provider/`, `acp-client.ts`, `mobile-client.ts`, `cut-proxy.ts`.
- `scripts/test.ts`: the test runner behind `bun run test` and `bun run test:paseo`.

## Commands

- `bun install`; `bun run typecheck`.
- `bun run test`: the unit tests; the daemon tests report themselves skipped.
- `bun run test:paseo`: the daemon tests, one file at a time, each against its own scratch daemon. The Paseo CLI comes from `PASEO_BIN`, else `paseo` on the `PATH`.

## Conventions

- Tests never reach a real daemon: the preload gives every test run a temporary `HOME` and `PASEO_HOME` and unsets `PASEO_HOST` and `PASEO_PASSWORD`; the scratch daemon helper refuses the default home (`~/.paseo`), port 6767 and a set `PASEO_HOST` before it runs anything.
- Never call `handle.detach()` on exit: exit is detach in the ACP sense only (release the subscriptions, leave the agent running).
- No password, credential or prompt text in logs or error messages.
- Pin dependencies exactly. Apache-2.0.
- British English; no em or en dashes in code, comments, messages or docs.
- Commit messages describe the change in plain terms.
