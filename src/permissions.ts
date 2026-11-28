// Paseo permission requests as ACP `session/request_permission`, ACP answers back to Paseo, and the
// `_paseo/permission_resolved` notification (bridge-permissions, design 7.6). Pure: no I/O.
//
// What Paseo 0.17.5 sends (test/fixtures/paseo/three-turns.json, deny.json): a request
// `{ id, provider, name, kind, title, detail, actions: [{ id, label, behavior }], metadata }`. For an
// ACP provider the actions are the provider's own options in order, `behavior` `allow` when the
// ACP kind starts with `allow`, and `metadata` keeps `toolCallId`, `rawRequest` (the provider's
// request params) and `options` (its options with their ACP kinds). Paseo accepts an answer
// `{ behavior, selectedActionId }` only when the behaviour matches the action's, so the bridge
// sends the chosen action's own behaviour with its exact ID.
import type { PermissionOption, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, ToolCallUpdate, ToolKind } from "@agentclientprotocol/sdk";
import type { AgentPermissionAction, AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { toolContent, toolKind, toolLocations } from "./timeline.ts";

const OPTION_KINDS: readonly PermissionOptionKind[] = ["allow_once", "allow_always", "reject_once", "reject_always"];

/** The params of `_paseo/permission_resolved` (protocol-paseo-extensions "Permission resolved notification"). */
export interface PaseoPermissionResolvedParams {
  readonly sessionId: string;
  readonly permissionId: string;
  readonly toolCallId?: string;
  readonly behavior: "allow" | "deny";
  /** The chosen action's ID, when Paseo reports one (a request withdrawn by the end of a turn has none). */
  readonly optionId?: string;
}

/**
 * The actions of a request. A request without any (not seen from an ACP provider) is offered as
 * `allow` and `deny`, answered with the behaviour alone.
 */
export function permissionActions(request: Pick<AgentPermissionRequest, "actions">): AgentPermissionAction[] {
  if (request.actions && request.actions.length > 0) return request.actions;
  return [
    { id: "allow", label: "Allow", behavior: "allow" },
    { id: "deny", label: "Deny", behavior: "deny" },
  ];
}

function keptOptionKinds(request: Pick<AgentPermissionRequest, "metadata">): Map<string, PermissionOptionKind> {
  const kinds = new Map<string, PermissionOptionKind>();
  const options = request.metadata?.options;
  if (!Array.isArray(options)) return kinds;
  for (const option of options as unknown[]) {
    if (option === null || typeof option !== "object") continue;
    const { optionId, kind } = option as { optionId?: unknown; kind?: unknown };
    if (typeof optionId === "string" && typeof kind === "string" && (OPTION_KINDS as readonly string[]).includes(kind)) kinds.set(optionId, kind as PermissionOptionKind);
  }
  return kinds;
}

/**
 * What makes an allow action persistent, as data: each rule says, for a request and one of its
 * allow actions, whether Paseo marks the action as lasting beyond the request. Paseo 0.18.1 has no
 * field for it on an action (`variant` and `intent` only say how to show it), so the marks are the
 * ones its providers actually send:
 *
 * - An ACP provider's own kind: Paseo keeps the provider's options with their ACP kinds in
 *   `metadata.options`, and an `allow_always` there is the provider's persistent option. (This is
 *   how the fake provider's `yes-always` arrives; the action itself has only an ID, a label and
 *   `behavior: "allow"`.)
 * - OpenCode's own action ID `allow_always`, which Paseo answers with OpenCode's "always" reply.
 *
 * A provider's request that carries no such mark (Claude's tool requests have only `allow` and
 * `deny`, with the provider's `suggestions` beside them) offers no persistent option: none is
 * invented. A new mark found for another provider is one more rule here.
 */
export interface PersistenceRule {
  readonly name: string;
  matches(request: Pick<AgentPermissionRequest, "provider" | "metadata">, action: AgentPermissionAction, kept: ReadonlyMap<string, PermissionOptionKind>): boolean;
}

export const PERSISTENCE_RULES: readonly PersistenceRule[] = [
  { name: "an ACP option of kind allow_always", matches: (_request, action, kept) => kept.get(action.id) === "allow_always" },
  { name: "OpenCode's allow_always action", matches: (request, action) => request.provider === "opencode" && action.id === "allow_always" },
];

function isPersistent(request: Pick<AgentPermissionRequest, "provider" | "metadata">, action: AgentPermissionAction, kept: ReadonlyMap<string, PermissionOptionKind>): boolean {
  return action.behavior === "allow" && PERSISTENCE_RULES.some((rule) => rule.matches(request, action, kept));
}

/**
 * The ACP kind of an action: `allow_always` for an allow action a persistence rule marks; else the
 * ACP provider's own kind when Paseo kept it in `metadata.options` and it agrees with the
 * behaviour (this keeps `reject_always`); else from the behaviour (allow `allow_once`, deny
 * `reject_once`).
 */
export function optionKind(
  action: AgentPermissionAction,
  kept?: ReadonlyMap<string, PermissionOptionKind>,
  request: Pick<AgentPermissionRequest, "provider" | "metadata"> = { provider: "", metadata: undefined },
): PermissionOptionKind {
  if (isPersistent(request, action, kept ?? new Map())) return "allow_always";
  const own = kept?.get(action.id);
  if (own !== undefined && own.startsWith(action.behavior === "allow" ? "allow" : "reject")) return own;
  return action.behavior === "allow" ? "allow_once" : "reject_once";
}

/** The ACP options of a request: one per action, in Paseo's order, the option ID the action ID. */
export function permissionOptions(request: Pick<AgentPermissionRequest, "actions" | "metadata"> & { provider?: string }): PermissionOption[] {
  const kept = keptOptionKinds(request);
  return permissionActions(request).map((action) => ({ optionId: action.id, name: action.label, kind: optionKind(action, kept, { provider: request.provider ?? "", metadata: request.metadata }) }));
}

/** The tool call a request is about: the ACP provider's own ID when Paseo kept it, else one made from the request. */
export function permissionToolCallId(request: Pick<AgentPermissionRequest, "id" | "metadata">): string {
  const kept = request.metadata?.toolCallId;
  return typeof kept === "string" && kept !== "" ? kept : `permission-${request.id}`;
}

function requestToolKind(request: AgentPermissionRequest): ToolKind | undefined {
  const raw = (request.metadata?.rawRequest as { toolCall?: { kind?: unknown } } | undefined)?.toolCall?.kind;
  if (typeof raw === "string") return toolKind({ detail: { type: "unknown", input: null, output: null }, metadata: { kind: raw }, name: request.name });
  if (request.detail) return toolKind({ detail: request.detail, name: request.name });
  return undefined;
}

/** The `session/request_permission` params for a Paseo request, with `_meta.paseo.permissionId`. */
export function toRequestPermission(sessionId: string, request: AgentPermissionRequest): RequestPermissionRequest {
  const kind = requestToolKind(request);
  const content = request.detail ? toolContent(request.detail) : [];
  const locations = request.detail ? toolLocations(request.detail) : [];
  const toolCall: ToolCallUpdate = {
    toolCallId: permissionToolCallId(request),
    title: request.title ?? request.name,
    ...(kind !== undefined ? { kind } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(request.input !== undefined ? { rawInput: request.input } : {}),
  };
  return {
    sessionId,
    toolCall,
    options: permissionOptions(request),
    _meta: { paseo: { permissionId: request.id, kind: request.kind, ...(request.description ? { description: request.description } : {}) } },
  };
}

/**
 * The answer to send to Paseo for the client's outcome: the chosen action's exact ID with that
 * action's behaviour. A `cancelled` outcome gives null: nothing is answered for the client (the
 * wiring cancels the turn, which ends the request in Paseo). An option ID the request does not
 * have also gives null, so nothing is granted by mistake.
 */
export function toPaseoResponse(request: Pick<AgentPermissionRequest, "actions">, outcome: RequestPermissionOutcome): AgentPermissionResponse | null {
  if (outcome.outcome !== "selected") return null;
  const action = permissionActions(request).find((candidate) => candidate.id === outcome.optionId);
  if (action === undefined) return null;
  if (!request.actions || request.actions.length === 0) return { behavior: action.behavior };
  return action.behavior === "allow" ? { behavior: "allow", selectedActionId: action.id } : { behavior: "deny", selectedActionId: action.id };
}

/**
 * The `_paseo/permission_resolved` params for Paseo's resolution of a request. `request` (as the
 * bridge received it) gives the tool call ID; without it the notification has none. Who answered
 * is not known (Paseo 0.17.5 does not say), so no field names a client.
 */
export function permissionResolvedParams(
  sessionId: string,
  resolved: { readonly requestId: string; readonly resolution: AgentPermissionResponse },
  request?: Pick<AgentPermissionRequest, "id" | "metadata">,
): PaseoPermissionResolvedParams {
  const optionId = resolved.resolution.selectedActionId;
  return {
    sessionId,
    permissionId: resolved.requestId,
    ...(request ? { toolCallId: permissionToolCallId(request) } : {}),
    behavior: resolved.resolution.behavior,
    ...(optionId !== undefined && optionId !== "" ? { optionId } : {}),
  };
}

/** The ACP permission request a Paseo request became, read back from `_meta.paseo.permissionId`. */
export function permissionIdOf(params: Pick<RequestPermissionRequest, "_meta">): string | undefined {
  const paseo = (params._meta as { paseo?: { permissionId?: unknown } } | null | undefined)?.paseo;
  return typeof paseo?.permissionId === "string" ? paseo.permissionId : undefined;
}
