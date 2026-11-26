# paseo-acp-bridge

An ACP agent over stdio, in TypeScript on Bun, that exposes the agents of a Paseo daemon as ACP sessions. It is a client of the Paseo daemon through `@getpaseo/client` (pinned exactly) and an ACP agent through `@agentclientprotocol/sdk` (pinned exactly).

## Layout

- `src/`: the bridge. `src/paseo-adapter.ts` is the only module that imports `@getpaseo/client/internal/*` or `@getpaseo/client/node`; a test checks this.
- `bin/paseo-acp-bridge`: the `sh` launcher.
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
