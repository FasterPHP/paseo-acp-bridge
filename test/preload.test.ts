// The preload's promise: a bridge started by a test with no target never resolves to the real
// `~/.paseo`.
import { expect, test } from "bun:test";
import { userInfo } from "node:os";
import { join } from "node:path";
import { defaultPaseoHome, homeFromEnvironment } from "../src/target.ts";

const base = process.env.PASEO_BRIDGE_TEST_BASE!;
const realDefault = join(userInfo().homedir, ".paseo");

test("the preload sets a temporary HOME and PASEO_HOME and unsets PASEO_HOST and PASEO_PASSWORD", () => {
  expect(base).toBeTruthy();
  expect(process.env.HOME!.startsWith(base)).toBe(true);
  expect(process.env.PASEO_HOME!.startsWith(base)).toBe(true);
  expect(process.env.PASEO_HOST).toBeUndefined();
  expect(process.env.PASEO_PASSWORD).toBeUndefined();
});

test("with no target, in the test process, the home is temporary", () => {
  expect(homeFromEnvironment()).toBe(process.env.PASEO_HOME!);
  const withoutPaseoHome = { ...process.env, PASEO_HOME: undefined };
  expect(homeFromEnvironment(withoutPaseoHome)).toBe(join(process.env.HOME!, ".paseo"));
  expect(defaultPaseoHome()).not.toBe(realDefault);
});

test("with no target, in a process the test starts, the home is temporary", () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== "PASEO_HOME") env[key] = value;
  const script = `import { homeFromEnvironment } from ${JSON.stringify(join(import.meta.dir, "..", "src", "target.ts"))}; console.log(homeFromEnvironment());`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { env });
  const resolved = child.stdout.toString().trim();
  expect(resolved).toBe(join(process.env.HOME!, ".paseo"));
  expect(resolved.startsWith(base)).toBe(true);
  expect(resolved).not.toBe(realDefault);
});
