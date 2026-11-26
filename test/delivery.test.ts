// Which failed sends may still have reached the daemon (the delivery check of bridge-sessions
// "Prompts never resent"), by the errors `@getpaseo/client` 0.17.5 raises.
import { expect, test } from "bun:test";
import { deliveryUnknown } from "../src/bridged-session.ts";

function connectionError(message: string, code: string, outcome?: string): Error {
  const error = new Error(message) as Error & { code: string; outcome?: string };
  error.name = "DaemonConnectionError";
  error.code = code;
  if (outcome !== undefined) error.outcome = outcome;
  return error;
}

test("written and then lost, or unanswered: the delivery is unknown", () => {
  expect(deliveryUnknown(connectionError("Connection lost", "DAEMON_CONNECTION_LOST", "unknown"))).toBe(true);
  expect(deliveryUnknown(connectionError("No response to send_agent_message_request after 60000ms", "DAEMON_REQUEST_TIMEOUT"))).toBe(true);
});

test("never written, or refused by the daemon: not delivered", () => {
  expect(deliveryUnknown(connectionError("Connection lost", "DAEMON_CONNECTION_LOST"))).toBe(false);
  expect(deliveryUnknown(connectionError("Timed out waiting for connection to send message", "DAEMON_REQUEST_TIMEOUT"))).toBe(false);
  expect(deliveryUnknown(new Error("sendAgentMessage rejected"))).toBe(false);
  expect(deliveryUnknown(undefined)).toBe(false);
});
