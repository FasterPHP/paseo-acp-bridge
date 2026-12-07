---
name: move-to-paseo
description: Move this session to Paseo so Paseo Desktop, the phone and other clients can continue it. For a harness run directly in its own terminal (Claude Code, Codex, OpenCode, Auggie). Only when the user asks.
disable-model-invocation: true
---

<!-- Written by paseo-acp-bridge install-skill {{version}}. Remove with: paseo-acp-bridge install-skill --uninstall -->

Run this one command and show its output to the user exactly as printed:

    paseo-acp-bridge import --current --provider <provider>

<provider> is the harness you are running in: `claude` for Claude Code, `codex` for Codex, `opencode` for OpenCode, `auggie` for Auggie. For any other harness use its Paseo provider ID if you know it; otherwise ask the user.

- Never run the command it prints, and never add a session ID, `--latest` or `--yes`: this session is still open, and importing it now would fork it. The user runs the printed command after exiting.
- If `paseo-acp-bridge` is not found, tell the user to install it with `npm install -g paseo-acp-bridge` or `bun add -g paseo-acp-bridge` (Bun is needed either way), then try again.
- If the command is refused by a sandbox, ask the user to run it themselves.
- If anything else goes wrong, point the user to "Moving a session to Paseo" in the paseo-acp-bridge README (https://github.com/FasterPHP/paseo-acp-bridge#readme), which gives the steps without the skill.
