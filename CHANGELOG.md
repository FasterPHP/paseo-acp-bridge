# Changelog

## Unreleased

- The `import` subcommand and `_paseo/import` (extension `import`): an open-session check, then Paseo imports the session; errors `session_open`, `already_imported` and `import_failed`.

- Error data is only `{ paseo: { error, target? } }`; every detail is in the message. `session/cancel` cancels any running turn. While the SDK reconnects, a call detects the daemon again and says it is not running when nothing accepts.

- First skeleton: the repository, its test infrastructure (a scratch Paseo daemon helper, a fake ACP provider, an ACP test client, a second Paseo client script and a cuttable TCP proxy) and the Paseo adapter.
- The daemon target (the CLI's precedence, the endpoint from `paseo.pid`, credentials), detection by connecting, `initialize` with honest capabilities and `_meta.paseo`, the `daemon_unreachable` error, the start command named for the user (`systemctl --user start paseo.service` for the default home with its user unit, else `paseo daemon start --home <home>`; the bridge never runs it) and `_paseo/connection`.
- The session methods: `session/list` with `_meta.paseo` per session, `session/new` with the default provider, `session/load` with complete backfill, `session/resume`, `session/prompt` answered on its own turn's end and refused with `turn_running` while another client's turn runs, `session/cancel`, and detach when the client leaves; the timeline mapping and `_paseo/turn`; permissions with Paseo's action IDs, the first answer winning, and withdrawal by `_paseo/permission_resolved` then `$/cancel_request`.
