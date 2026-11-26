// The bridge's daemon target. For now only the default home; the precedence of `--host`, `--home`,
// `PASEO_HOST` and `PASEO_HOME` comes with the target resolver.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The default Paseo home, `~/.paseo`, of `HOME` as the environment gives it now. (Bun's
 * `os.homedir()` keeps the value HOME had at start-up, so HOME is read first.)
 */
export function defaultPaseoHome(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  return resolve(join(home, ".paseo"));
}

/** The home a target without `--host` or `--home` resolves to: `PASEO_HOME`, else the default home. */
export function homeFromEnvironment(env: Record<string, string | undefined> = process.env): string {
  return env.PASEO_HOME !== undefined && env.PASEO_HOME !== "" ? resolve(env.PASEO_HOME) : defaultPaseoHome(env);
}
