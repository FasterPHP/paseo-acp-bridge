# paseo-acp-bridge

An [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent over stdio that exposes the agents of a [Paseo](https://paseo.sh) daemon as ACP sessions. Any ACP client (acp-tui, Zed's agent panel, JetBrains AI Chat) can then list, open, prompt and answer the permissions of the same agents that Paseo Desktop and the Paseo app show, with every client seeing the same conversation.

Status: an early skeleton, not yet released. Interfaces may change without notice.

## Requirements

- [Bun](https://bun.sh) 1.3.14 or later.
- A Paseo daemon (`@getpaseo/cli`), for real use and for the opt-in daemon tests.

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
