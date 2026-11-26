# Changelog

## Unreleased

- First skeleton: the repository, its test infrastructure (a scratch Paseo daemon helper, a fake ACP provider, an ACP test client, a second Paseo client script and a cuttable TCP proxy) and the Paseo adapter.
- The daemon target (the CLI's precedence, the endpoint from `paseo.pid`, credentials), detection by connecting, `initialize` with honest capabilities and `_meta.paseo`, the `daemon_unreachable` error, `_paseo/daemon/start` (systemd for the default home with its user unit, else `paseo daemon start`) and `_paseo/connection`.
