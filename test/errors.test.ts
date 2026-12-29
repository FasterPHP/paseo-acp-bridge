// The data of every error the bridge originates: the kind and the target, nothing else.
import { describe, expect, test } from "bun:test";
import { BRIDGE_ERROR_CODES, BRIDGE_ERROR_RPC_CODE, bridgeError, bridgeErrorCode } from "../src/errors.ts";

describe("Error data", () => {
  test("every kind's data has no key beyond paseo.error and paseo.target", () => {
    expect(BRIDGE_ERROR_CODES).toEqual([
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
    ]);
    for (const code of BRIDGE_ERROR_CODES) {
      const without = bridgeError(code, `a message for ${code}`);
      expect(without.code).toBe(BRIDGE_ERROR_RPC_CODE);
      expect(without.code).not.toBe(-32000);
      expect(without.data).toEqual({ paseo: { error: code } });
      const withTarget = bridgeError(code, `a message for ${code}`, "tcp://127.0.0.1:16790");
      expect(withTarget.data).toEqual({ paseo: { error: code, target: "tcp://127.0.0.1:16790" } });
      expect(Object.keys(withTarget.data as object)).toEqual(["paseo"]);
      expect(Object.keys((withTarget.data as { paseo: object }).paseo).sort()).toEqual(["error", "target"]);
      expect(bridgeErrorCode(withTarget)).toBe(code);
    }
  });
});
