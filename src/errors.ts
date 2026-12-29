// Errors the bridge originates. Each carries `data: { paseo: { error, target? } }` and nothing
// else: `error` is one of the kinds below and `target` the daemon's target where one applies.
// Every detail a person should read is in the message, which any ACP client can show as it is
// (some clients append `data` to the message, so it stays small). None uses ACP's
// authentication-required code (-32000), so no client mistakes them for a login prompt. The
// debug log keeps the full detail (never secrets).
import { RequestError } from "@agentclientprotocol/sdk";

/** Every kind of error the bridge originates. */
export const BRIDGE_ERROR_CODES = [
  "daemon_unreachable",
  "daemon_auth_failed",
  "turn_running",
  "turn_failed",
  "delivery_unconfirmed",
  "no_provider",
  "session_not_found",
  "session_unreadable",
  "workspace_required",
  "workspace_unavailable",
  "config_rejected",
  "session_open",
  "already_imported",
  "import_failed",
  "restore_failed",
] as const;

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

/** The JSON-RPC code of every error the bridge originates (JSON-RPC's internal error). */
export const BRIDGE_ERROR_RPC_CODE = -32603;

/** An ACP error whose data is exactly `{ paseo: { error, target? } }`. */
export function bridgeError(code: BridgeErrorCode, message: string, target?: string): RequestError {
  return new RequestError(BRIDGE_ERROR_RPC_CODE, message, { paseo: { error: code, ...(target === undefined ? {} : { target }) } });
}

/** The bridge error code an error carries, if it is one. */
export function bridgeErrorCode(error: unknown): BridgeErrorCode | undefined {
  const data = (error as { data?: { paseo?: { error?: unknown } } } | undefined)?.data;
  const code = data?.paseo?.error;
  return typeof code === "string" ? (code as BridgeErrorCode) : undefined;
}
