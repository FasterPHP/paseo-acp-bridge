// `import --current`: what to do to move the session this command runs in to Paseo. It prints
// steps and never imports, never builds a `Daemon` and never touches the network: the session is
// still open, so importing it now would fork it.
import { shellWord } from "../daemon.ts";
import { providerCandidates, type ProviderCandidate } from "./provider-config.ts";
import { currentSessionOf, getHandoverRow, environmentMismatch, harnessName, importableOf, notImportableMessage, rowProviderFor, type HandoverEnv } from "./handover.ts";

export interface CurrentOutcome {
  /** Text for stdout, or the JSON line. */
  readonly stdout: string;
  /** 0 when steps or the alternative were printed, 1 when nothing could be said. */
  readonly status: number;
}

/** The workspace choice the printed commands carry: `--new-workspace`, or `--workspace <value>`. */
export type CurrentWorkspace = { readonly kind: "new" } | { readonly kind: "join"; readonly value: string };

function workspaceArgs(workspace?: CurrentWorkspace): string[] {
  if (workspace === undefined) return [];
  return workspace.kind === "new" ? ["--new-workspace"] : ["--workspace", workspace.value];
}

/** The import command for a known session. */
function importCommand(provider: string, sessionId: string, cwd: string, workspace?: CurrentWorkspace): string {
  return ["paseo-acp-bridge", "import", sessionId, "--provider", provider, "--cwd", cwd, ...workspaceArgs(workspace)].map(shellWord).join(" ");
}

function latestCommand(provider: string, cwd?: string, workspace?: CurrentWorkspace): string {
  return ["paseo-acp-bridge", "import", "--latest", "--provider", provider, ...(cwd === undefined ? [] : ["--cwd", cwd]), ...workspaceArgs(workspace)].map(shellWord).join(" ");
}

const WORKSPACE_HINT = "Add --workspace <name> to join another of this folder's workspaces instead.";

/** `[label]` heading a command when there are several candidates. */
function labelOf(candidate: ProviderCandidate): string {
  return `[${candidate.label ?? candidate.provider}]`;
}

/**
 * @param paseoHome the Paseo home whose `config.json` names the provider IDs to use; absent for a
 *   remote target, where the provider is used as given.
 */
export async function describeCurrent(provider: string, env: HandoverEnv, cwd: string, json: boolean, paseoHome?: string, choice?: CurrentWorkspace): Promise<CurrentOutcome> {
  // Said in full although it is the default: another, older bridge may run the command.
  const workspace: CurrentWorkspace = choice ?? { kind: "new" };
  // A custom provider (`claude-acp`) is read through its harness's rows.
  const rows = rowProviderFor(provider, paseoHome);
  const importable = importableOf(rows);
  const found = await currentSessionOf(rows, env, cwd);
  const sessionId = found.found ? found.sessionId : null;
  const dir = found.found ? found.cwd : (found.latestCwd ?? cwd);
  const harness = harnessName(rows);
  const inPaseo = (env.PASEO_AGENT_ID ?? "") !== "";
  if (!importable.importable) {
    const text = `${notImportableMessage(rows, importable.alternative)}\n`;
    return { stdout: json ? `${JSON.stringify({ provider, sessionId, cwd: dir, importable: false, command: null })}\n` : text, status: 0 };
  }
  const configured = paseoHome === undefined ? [] : providerCandidates(provider, paseoHome);
  const candidates: ProviderCandidate[] = configured.length > 0 ? configured : [{ provider }];
  const commandFor = (candidate: ProviderCandidate): string => (found.found ? importCommand(candidate.provider, found.sessionId, found.cwd, workspace) : latestCommand(candidate.provider, dir, workspace));
  const command = commandFor(candidates[0]!);
  if (json) {
    const list = configured.map((candidate) => ({ provider: candidate.provider, ...(candidate.label !== undefined ? { label: candidate.label } : {}), command: commandFor(candidate) }));
    return { stdout: `${JSON.stringify({ provider, sessionId, cwd: dir, importable: true, command, ...(inPaseo ? { alreadyInPaseo: true } : {}), ...(list.length > 0 ? { candidates: list } : {}) })}\n`, status: 0 };
  }
  const lines: string[] = [];
  const mismatch = environmentMismatch(rows, env);
  if (mismatch !== undefined) lines.push(`This environment looks like ${mismatch.harness}, not ${harness}; using --provider ${provider}.`);
  if (inPaseo) lines.push("This session may already be one Paseo runs (PASEO_AGENT_ID is set); if it shows in Paseo already, there is nothing to move.");
  if (!found.found) lines.push(getHandoverRow(rows)?.noIdReason ?? `The bridge cannot find this session's ID for ${harness}.`);
  lines.push(`To move this ${harness} session to Paseo:`, `  1. Exit ${harness}.`);
  if (candidates.length === 1) {
    lines.push("  2. In a terminal, run:", `     ${command}`);
    if (found.found) lines.push(`     (or, from ${dir}: ${latestCommand(candidates[0]!.provider, undefined, workspace)})`);
  } else {
    lines.push(`  2. In a terminal, run one of these (Paseo here has several ${harness} providers):`);
    for (const candidate of candidates) {
      lines.push(`     ${labelOf(candidate)}`, `     ${commandFor(candidate)}`);
      if (found.found) lines.push(`     (or, from ${dir}: ${latestCommand(candidate.provider, undefined, workspace)})`);
    }
  }
  if (choice === undefined) lines.push(WORKSPACE_HINT);
  if (found.found && found.note !== undefined) lines.push(`Note: ${found.note}.`);
  lines.push(
    "It then shows in Paseo Desktop, on the phone, and in any ACP client through paseo-acp-bridge (acp-tui -r).",
    "Do not run the import before exiting: importing an open session forks it.",
  );
  return { stdout: `${lines.join("\n")}\n`, status: 0 };
}
