// Errors the bridge originates. Each carries `data.paseo.error` (one of the codes below) and a
// message any ACP client can show as it is. None uses ACP's authentication-required code (-32000),
// so no client mistakes them for a login prompt.
import { RequestError } from "@agentclientprotocol/sdk";

export type BridgeErrorCode = "daemon_unreachable" | "daemon_start_failed" | "turn_running" | "delivery_unconfirmed" | "no_provider";

/** The JSON-RPC code of every error the bridge originates (JSON-RPC's internal error). */
export const BRIDGE_ERROR_RPC_CODE = -32603;

/** An ACP error with `data.paseo.error` and, beside it, any further fields in `details`. */
export function bridgeError(code: BridgeErrorCode, message: string, details: Record<string, unknown> = {}): RequestError {
  return new RequestError(BRIDGE_ERROR_RPC_CODE, message, { paseo: { error: code, ...details } });
}

/** The bridge error code an error carries, if it is one. */
export function bridgeErrorCode(error: unknown): BridgeErrorCode | undefined {
  const data = (error as { data?: { paseo?: { error?: unknown } } } | undefined)?.data;
  const code = data?.paseo?.error;
  return typeof code === "string" ? (code as BridgeErrorCode) : undefined;
}
