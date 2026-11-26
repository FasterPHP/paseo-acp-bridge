// Test preload: every `bun test` run gets a temporary HOME and PASEO_HOME, and PASEO_HOST and
// PASEO_PASSWORD are unset, so no test, and no process a test starts (children inherit
// `process.env`), can resolve its Paseo target to the user's own home (`~/.paseo`) or reach the
// user's own daemon. A test that needs a daemon starts a scratch one (test/scratch-daemon.ts).
//
// The real home is kept in PASEO_BRIDGE_TEST_REAL_HOME (from the password database, not from HOME),
// so the guards and the tests can tell it apart from the temporary one.
//
// Under `bun test --parallel` the preload runs once per test file, so each file removes its own
// directory when its tests are done.
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "paseo-acp-bridge-test-"));
process.env.PASEO_BRIDGE_TEST_REAL_HOME ??= userInfo().homedir;
process.env.HOME = join(base, "home");
process.env.PASEO_HOME = join(base, "paseo-home");
mkdirSync(process.env.HOME, { recursive: true });
delete process.env.PASEO_HOST;
delete process.env.PASEO_PASSWORD;
process.env.PASEO_BRIDGE_TEST_BASE = base;
afterAll(() => rmSync(base, { recursive: true, force: true }));
