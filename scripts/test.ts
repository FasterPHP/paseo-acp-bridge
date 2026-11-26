// `bun run test` and `bun run test:paseo`.
//
//   bun run test [paths...] [bun test flags]
//     The unit tests in Bun's worker processes (`--parallel=<workers>`, 4 by default,
//     PASEO_BRIDGE_TEST_WORKERS). The daemon tests (`*.paseo.test.ts`) are in the run but skip
//     themselves, and the runner says why.
//
//   bun run test:paseo [paths...] [bun test flags]
//     The daemon tests only, with PASEO_BRIDGE_DAEMON_TESTS=1, one file at a time in its own
//     `bun test` process (each file starts and stops its own scratch daemon). The Paseo CLI is
//     PASEO_BIN, else `paseo` on the PATH; without either the tests skip themselves with the reason.
//
// The exit status is non-zero if any run failed.
import { Glob } from "bun";
import { relative, resolve } from "node:path";
import { daemonTestGate } from "../test/scratch-daemon.ts";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const paseo = argv.includes("--paseo");
const rest = argv.filter((arg) => arg !== "--paseo");
const paths = rest.filter((arg) => !arg.startsWith("-") && /\.(ts|js)$|\/$|^test/.test(arg));
const flags = rest.filter((arg) => !paths.includes(arg));

function workers(): number {
  const raw = process.env.PASEO_BRIDGE_TEST_WORKERS;
  const n = raw === undefined || raw === "" ? 4 : Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`PASEO_BRIDGE_TEST_WORKERS must be a positive integer, not ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return n;
}

async function run(args: string[], env: Record<string, string | undefined>): Promise<number> {
  const child = Bun.spawn([process.execPath, "test", ...args], { cwd: root, env, stdout: "inherit", stderr: "inherit" });
  return child.exited;
}

if (!paseo) {
  const env = { ...process.env };
  delete env.PASEO_BRIDGE_DAEMON_TESTS;
  const gate = daemonTestGate({ ...env });
  console.log(`daemon tests (*.paseo.test.ts): skipped, ${gate.enabled ? "" : gate.reason}`);
  process.exit(await run([`--parallel=${workers()}`, ...flags, ...paths], env));
}

const files = [...new Glob("test/**/*.paseo.test.ts").scanSync({ cwd: root })]
  .sort()
  .filter((file) => paths.length === 0 || paths.some((path) => resolve(root, file).startsWith(resolve(process.cwd(), path))));
const env = { ...process.env, PASEO_BRIDGE_DAEMON_TESTS: "1" };
const gate = daemonTestGate(env);
if (!gate.enabled) console.log(`daemon tests: skipped, ${gate.reason}`);
else console.log(`daemon tests: ${files.length} files, serially, with ${gate.bin}`);
let failed = 0;
for (const file of files) {
  console.log(`\n== ${relative(root, resolve(root, file))}`);
  if ((await run([...flags, `./${file}`], env)) !== 0) failed++;
}
console.log(`\ndaemon tests: ${files.length - failed} of ${files.length} files passed`);
process.exit(failed === 0 ? 0 : 1);
