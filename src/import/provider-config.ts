// The Paseo provider IDs a harness runs under, read from Paseo's own `config.json` (never from a
// client's data), so `import --current` can print a command that names a provider the daemon has.
// Read-only and offline: it never connects, and any problem with the file means "no candidates".
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ACP_ADAPTERS } from "./handover.ts";

/** One provider that may run the harness. */
export interface ProviderCandidate {
  readonly provider: string;
  /**
   * What heads the provider's command when there are several, without the brackets: `<id>: <label>`
   * for a custom provider with a label, the bare ID without one, `<id>: built in, if installed where
   * Paseo runs` for a built-in Paseo is not told about, and `<id>: built in` for one the file names.
   */
  readonly label?: string;
}

/** Paseo's built-in providers that are enabled unless the configuration says otherwise. */
const BUILT_IN = new Set(["claude", "codex", "opencode", "copilot", "pi"]);

interface ProviderEntry {
  enabled?: unknown;
  extends?: unknown;
  label?: unknown;
  command?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether some element of `command` is the adapter's program or holds its name as a word. */
export function commandNames(command: unknown, adapter: string): boolean {
  if (!Array.isArray(command)) return false;
  const escaped = adapter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`);
  return command.some((part) => typeof part === "string" && (basename(part) === adapter || word.test(part)));
}

/** The providers of a parsed configuration that can run `provider`'s harness, in file order. */
export function candidatesIn(config: unknown, provider: string): ProviderCandidate[] {
  if (!isRecord(config) || !isRecord(config.agents) || !isRecord(config.agents.providers)) return [];
  const entries = config.agents.providers as Record<string, unknown>;
  const adapter = Object.hasOwn(ACP_ADAPTERS, provider) ? ACP_ADAPTERS[provider] : undefined;
  const labelOf = (id: string, entry: ProviderEntry): { label: string } =>
    typeof entry.label === "string" && entry.label !== "" ? { label: `${id}: ${entry.label}` } : { label: id };
  // Custom providers in file order, then the built-in: a custom one is what its owner set up.
  const out: ProviderCandidate[] = [];
  const own = Object.hasOwn(entries, provider) && isRecord(entries[provider]) ? (entries[provider] as ProviderEntry) : undefined;
  let builtIn: ProviderCandidate | undefined;
  if (own !== undefined ? own.enabled !== false : BUILT_IN.has(provider)) {
    builtIn = BUILT_IN.has(provider)
      ? { provider, label: own !== undefined ? `${provider}: built in` : `${provider}: built in, if installed where Paseo runs` }
      : { provider, ...labelOf(provider, own ?? {}) };
  }
  for (const [id, raw] of Object.entries(entries)) {
    if (id === provider || !isRecord(raw)) continue;
    const entry = raw as ProviderEntry;
    if (entry.enabled === false) continue;
    const extendsProvider = entry.extends === provider;
    const adapterProvider = entry.extends === "acp" && adapter !== undefined && commandNames(entry.command, adapter);
    if (extendsProvider || adapterProvider) out.push({ provider: id, ...labelOf(id, entry) });
  }
  if (builtIn !== undefined) out.push(builtIn);
  return out;
}

/** The candidates for `provider` from `<paseoHome>/config.json`; none when it is absent or unrecognised. */
export function providerCandidates(provider: string, paseoHome: string): ProviderCandidate[] {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8"));
  } catch {
    return [];
  }
  return candidatesIn(config, provider);
}

/**
 * The harness a custom provider of Paseo's configuration runs, as the key of the check and handover
 * rows: the provider's `extends` (followed through other providers) when it names a harness, else
 * the harness whose ACP adapter an `acp` provider's command names. Undefined for a provider the
 * file does not define or one that runs no known harness. Local home only.
 */
export function harnessOf(provider: string, paseoHome: string): string | undefined {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(config) || !isRecord(config.agents) || !isRecord(config.agents.providers)) return undefined;
  const entries = config.agents.providers as Record<string, unknown>;
  let id = provider;
  for (let hops = 0; hops < 8; hops++) {
    const raw = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (!isRecord(raw)) return undefined;
    const entry = raw as ProviderEntry;
    if (typeof entry.extends !== "string") return undefined;
    if (Object.hasOwn(ACP_ADAPTERS, entry.extends)) return entry.extends;
    if (entry.extends === "acp") {
      return Object.keys(ACP_ADAPTERS).find((harness) => commandNames(entry.command, ACP_ADAPTERS[harness]!));
    }
    id = entry.extends;
  }
  return undefined;
}
