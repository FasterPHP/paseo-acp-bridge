// Permission mapping against the requests Paseo 0.17.5 sent for the fake provider
// (test/fixtures/paseo/three-turns.json and deny.json): bridge-permissions "Paseo permission
// requests as ACP requests", "Answers name the exact action", and protocol-paseo-extensions
// "Permission resolved notification".
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { optionKind, permissionIdOf, permissionOptions, permissionResolvedParams, toPaseoResponse, toRequestPermission } from "../src/permissions.ts";

interface Fixture {
  agentId: string;
  live: { event: { type: string; request?: AgentPermissionRequest; requestId?: string; resolution?: AgentPermissionResponse } }[];
  pendingPermissions?: AgentPermissionRequest[];
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "paseo", `${name}.json`), "utf8")) as Fixture;
}

function requested(f: Fixture): AgentPermissionRequest {
  return f.live.find((m) => m.event.type === "permission_requested")!.event.request!;
}

function resolved(f: Fixture): { requestId: string; resolution: AgentPermissionResponse } {
  const event = f.live.find((m) => m.event.type === "permission_resolved")!.event;
  return { requestId: event.requestId!, resolution: event.resolution! };
}

describe("Paseo permission requests as ACP requests", () => {
  test("three actions: options in Paseo's order, IDs equal to the action IDs, kinds allow_once, allow_always, reject_once", () => {
    const f = fixture("three-turns");
    const request = requested(f);
    const params = toRequestPermission(f.agentId, request);
    expect(params.options).toEqual([
      { optionId: "yes", name: "Yes", kind: "allow_once" },
      { optionId: "yes-always", name: "Yes, always", kind: "allow_always" },
      { optionId: "no", name: "No", kind: "reject_once" },
    ]);
    expect(params.sessionId).toBe(f.agentId);
    expect(params._meta).toEqual({ paseo: { permissionId: request.id, kind: "tool" } });
    expect(permissionIdOf(params)).toBe(request.id);
  });

  test("the tool call is the provider's own, from metadata.toolCallId, with its kind and diff", () => {
    const f = fixture("three-turns");
    const params = toRequestPermission(f.agentId, requested(f));
    expect(params.toolCall).toEqual({
      toolCallId: "t3-permission",
      title: "Write notes.txt",
      kind: "edit",
      content: [{ type: "diff", path: "<cwd>/notes.txt", oldText: null, newText: "notes\n" }],
      locations: [{ path: "<cwd>/notes.txt" }],
    });
  });

  test("the snapshot's pendingPermissions give the same request (for re-issue after a reconnect)", () => {
    const f = fixture("deny");
    expect(toRequestPermission(f.agentId, f.pendingPermissions![0]!)).toEqual(toRequestPermission(f.agentId, requested(f)));
  });

  test("without the ACP kinds (a native provider), kinds from the behaviour", () => {
    const request: AgentPermissionRequest = {
      id: "p1",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      title: "Run ls",
      detail: { type: "shell", command: "ls" },
      actions: [
        { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
        { id: "always", label: "Always allow", behavior: "allow", variant: "secondary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    };
    expect(permissionOptions(request).map((o) => o.kind)).toEqual(["allow_once", "allow_once", "reject_once"]);
    const params = toRequestPermission("s", request);
    expect(params.toolCall).toMatchObject({ toolCallId: "permission-p1", title: "Run ls", kind: "execute", content: [{ type: "content", content: { type: "text", text: "$ ls" } }] });
  });

  test("a kept ACP kind that contradicts the behaviour is not trusted", () => {
    expect(optionKind({ id: "x", label: "X", behavior: "deny" }, new Map([["x", "allow_always"]]))).toBe("reject_once");
    expect(optionKind({ id: "x", label: "X", behavior: "deny" }, new Map([["x", "reject_always"]]))).toBe("reject_always");
  });

  test("a request without actions is offered as allow and deny, answered by behaviour alone", () => {
    const request: AgentPermissionRequest = { id: "p2", provider: "x", name: "plan", kind: "plan" };
    expect(permissionOptions(request)).toEqual([
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "deny" })).toEqual({ behavior: "deny" });
  });
});

describe("Persistent allow actions offered", () => {
  const allowDeny: AgentPermissionRequest = {
    id: "p3",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    actions: [
      { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ],
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
  };

  test("Only allow and deny: exactly two options, allow_once and reject_once, even with suggestions beside them", () => {
    expect(permissionOptions(allowDeny)).toEqual([
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
  });

  test("A Claude request with no actions and no suggestions (an ask rule) is offered allow_once and reject_once only", () => {
    const request: AgentPermissionRequest = {
      id: "p5",
      provider: "claude",
      name: "Write",
      kind: "tool",
      input: { file_path: "/p/probe1.txt", content: "hi" },
      metadata: { toolUseId: "toolu_1" },
    } as AgentPermissionRequest;
    const options = permissionOptions(request);
    expect(options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    expect(toPaseoResponse(request, { outcome: "selected", optionId: options[0]!.optionId })).toEqual({ behavior: "allow" });
  });

  test("Persistent action present: the ACP provider's allow_always option is the second of three, with its own label and ID", () => {
    const request = requested(fixture("three-turns"));
    const options = permissionOptions(request);
    expect(options.map((o) => [o.optionId, o.name, o.kind])).toEqual([
      ["yes", "Yes", "allow_once"],
      ["yes-always", "Yes, always", "allow_always"],
      ["no", "No", "reject_once"],
    ]);
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "yes-always" })).toEqual({ behavior: "allow", selectedActionId: "yes-always" });
  });

  test("OpenCode's own allow_always action is offered as allow_always; the same ID from another provider is not", () => {
    const actions = [
      { id: "allow_always", label: "Allow always", behavior: "allow" as const, variant: "secondary" as const },
      { id: "allow_once", label: "Allow once", behavior: "allow" as const, variant: "primary" as const },
      { id: "deny", label: "Deny", behavior: "deny" as const, variant: "danger" as const },
    ];
    const opencode: AgentPermissionRequest = { id: "p4", provider: "opencode", name: "bash", kind: "tool", actions };
    expect(permissionOptions(opencode).map((o) => o.kind)).toEqual(["allow_always", "allow_once", "reject_once"]);
    expect(permissionOptions({ ...opencode, provider: "other" }).map((o) => o.kind)).toEqual(["allow_once", "allow_once", "reject_once"]);
  });

  test("nothing is invented: a deny action is never persistent, and no rule marks a plain allow", () => {
    const request: AgentPermissionRequest = {
      ...allowDeny,
      provider: "opencode",
      actions: [{ id: "allow_always", label: "No more", behavior: "deny" }],
    };
    expect(permissionOptions(request).map((o) => o.kind)).toEqual(["reject_once"]);
    expect(permissionOptions(allowDeny).some((o) => o.kind === "allow_always")).toBe(false);
  });
});

describe("Answers name the exact action", () => {
  test("chooser: the second allow action chosen is sent as its own ID, with its behaviour", () => {
    const request = requested(fixture("three-turns"));
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "yes-always" })).toEqual({ behavior: "allow", selectedActionId: "yes-always" });
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "yes" })).toEqual({ behavior: "allow", selectedActionId: "yes" });
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "no" })).toEqual({ behavior: "deny", selectedActionId: "no" });
  });

  test("the recorded answer is what Paseo resolved with", () => {
    const f = fixture("three-turns");
    expect(toPaseoResponse(requested(f), { outcome: "selected", optionId: "yes-always" })).toEqual(resolved(f).resolution);
  });

  test("cancelled, or an option the request does not have, answers nothing", () => {
    const request = requested(fixture("three-turns"));
    expect(toPaseoResponse(request, { outcome: "cancelled" })).toBeNull();
    expect(toPaseoResponse(request, { outcome: "selected", optionId: "allow" })).toBeNull();
  });
});

describe("Permission resolved notification", () => {
  test("fields: another client answers with action no", () => {
    const f = fixture("deny");
    const request = requested(f);
    const params = permissionResolvedParams(f.agentId, resolved(f), request);
    expect(params).toEqual({ sessionId: f.agentId, permissionId: request.id, toolCallId: "t1-permission", behavior: "deny", optionId: "no" });
    expect(Object.keys(params).sort()).toEqual(["behavior", "optionId", "permissionId", "sessionId", "toolCallId"]);
  });

  test("a resolution with no action (a request withdrawn as the turn ends) has no optionId; unknown request, no toolCallId", () => {
    expect(permissionResolvedParams("s", { requestId: "p", resolution: { behavior: "deny", message: "turn ended" } })).toEqual({ sessionId: "s", permissionId: "p", behavior: "deny" });
  });
});
