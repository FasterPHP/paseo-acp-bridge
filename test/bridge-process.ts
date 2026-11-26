// Helpers for tests that run the bridge as a process: spawn it under the ACP test client, catch an
// ACP error as a plain record, and make stub programs that record their arguments.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AcpTestClient, type AcpTestClientOptions } from "./acp-client.ts";

export const BRIDGE_MAIN = resolve(import.meta.dir, "..", "src", "main.ts");
export const BRIDGE_BIN = resolve(import.meta.dir, "..", "bin", "paseo-acp-bridge");

/** A copy of `process.env` with the given changes (`undefined` removes a variable). */
export function envWith(changes: Record<string, string | undefined>, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const env = { ...base };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Spawns `bun src/main.ts <args>` under the ACP test client. */
export function spawnBridge(args: string[], env: Record<string, string | undefined>, options: Partial<AcpTestClientOptions> = {}): AcpTestClient {
  return AcpTestClient.spawn({ command: [process.execPath, BRIDGE_MAIN, ...args], env, ...options });
}

export interface CaughtError {
  code: number | undefined;
  message: string;
  data: unknown;
}

/** Awaits `promise`, expecting it to reject; returns the error's code, message and data. */
export async function caught(promise: Promise<unknown>): Promise<CaughtError> {
  try {
    await promise;
  } catch (error) {
    const record = error as { code?: number; message?: string; data?: unknown };
    return { code: record.code, message: String(record.message ?? error), data: record.data };
  }
  throw new Error("expected a rejection");
}

/** A temporary directory under the preload's base. */
export function tempDir(prefix: string): string {
  const base = process.env.PASEO_BRIDGE_TEST_BASE ?? process.env.TMPDIR ?? "/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${prefix}-`));
}

export interface StubProgram {
  readonly path: string;
  /** Every argument list the stub was called with, one line each. */
  calls(): string[];
}

/** Writes an executable `sh` stub `name` in `dir` that records its arguments, prints `stderr` and exits `status`. */
export function stubProgram(dir: string, name: string, behaviour: { status?: number; stderr?: string } = {}): StubProgram {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  const record = join(dir, `${name}.calls`);
  const stderr = behaviour.stderr ?? "";
  const script = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${record}'`,
    ...(stderr === "" ? [] : [`printf '%b' '${stderr.replace(/'/g, "")}' >&2`]),
    `exit ${behaviour.status ?? 0}`,
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter((line) => line !== "") : []),
  };
}

/** The `_meta.paseo` of an initialize answer. */
export function paseoMeta(initialize: { agentCapabilities?: { _meta?: Record<string, unknown> | null } | null }): Record<string, any> {
  return ((initialize.agentCapabilities?._meta ?? {}) as { paseo?: Record<string, any> }).paseo ?? {};
}
