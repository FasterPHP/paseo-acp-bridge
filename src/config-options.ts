// A session's config options, built from the daemon's provider discovery and the agent's
// snapshot, and the rule for what the bridge offers.
//
// - `provider` (src/session-handler.ts) lists the daemon's available providers on a new session
//   and only the session's own once it exists; the options below follow the provider chosen.
// - `model` from the provider's models, `mode` from its modes (also given as ACP `modes`),
//   `thought_level` from the current model's thinking options, and `auto_accept` (Paseo's own
//   boolean control, the only control a custom ACP provider has) for clients that advertise
//   boolean config options.
// - Offered only where settable. Discovery does not say whether a setter works (an ACP provider
//   that lists a model's reasoning efforts in the model's `_meta` may have no way to set them), so
//   what is known is kept per provider and model in `Settability`, seeded from `KNOWN_SETTABILITY`
//   and learnt from the daemon's own answers:
//     * a snapshot with no thought level asked for (`thinkingOptionId` null) whose
//       `effectiveThinkingOptionId` is set: the provider reports a current level, so it is
//       settable for that model; one whose effective level is null while discovery lists levels
//       for the model: not settable. A seeded `true` is never overridden by this rule (Claude's
//       snapshot has a null effective level right after creation although its setter works);
//     * a setter that resolves and whose refreshed snapshot shows the value: settable;
//     * a refusal with Paseo's "no route" text (`<provider> does not expose ACP mode switching`,
//       `... model selection`, `... thought-level selection`): not settable. This is the only
//       thing that can turn a seeded `true` into `false`.
//   An option nothing is known about yet is offered; a refusal fails the set with
//   `config_rejected` and drops the option from that provider's (and model's) later lists.
import type { SessionConfigOption, SessionModeState } from "@agentclientprotocol/sdk";

export interface CatalogModel {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly thinkingOptions?: readonly { readonly id: string; readonly label: string; readonly description?: string; readonly isDefault?: boolean }[];
  readonly defaultThinkingOptionId?: string;
}

export interface CatalogMode {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** What the daemon's discovery says about one provider. */
export interface ProviderCatalog {
  readonly provider: string;
  readonly label?: string;
  /** Paseo's description of the provider, when it has one. */
  readonly description?: string;
  readonly models: readonly CatalogModel[];
  readonly modes: readonly CatalogMode[];
  /** Whether Paseo offers its `auto_accept` toggle for this provider. */
  readonly autoAccept: boolean;
  /** The mode a new agent starts in, when known (Paseo's `defaultModeId`, else what a new agent reported). */
  readonly defaultMode?: string | null;
}

/** A session's current values. */
export interface ConfigValues {
  model: string | null;
  mode: string | null;
  thinking: string | null;
  autoAccept: boolean;
}

export type ConfigOptionId = "model" | "mode" | "thought_level" | "auto_accept";

export const CONFIG_OPTION_IDS: readonly ConfigOptionId[] = ["model", "mode", "thought_level", "auto_accept"];

/**
 * What is known in advance per Paseo provider ID: `true` settable, `false` not, absent unknown.
 * `thought_level` may be given per model. Probes of real providers fill this in; the bridge learns
 * the rest at run time.
 */
export const KNOWN_SETTABILITY: Readonly<Record<string, { readonly mode?: boolean; readonly model?: boolean; readonly thought_level?: boolean | Readonly<Record<string, boolean>> }>> = {
  // Claude's three setters work through Paseo's adapter, per model wherever discovery lists levels.
  claude: { mode: true, model: true, thought_level: true },
};

/** Paseo's refusal when a provider has no route for an option. */
export const NO_ROUTE = /does not expose ACP (mode switching|model selection|thought-level selection)/;

export class Settability {
  private readonly learnt = new Map<string, boolean>();
  private readonly seed: typeof KNOWN_SETTABILITY;

  constructor(seed: typeof KNOWN_SETTABILITY = KNOWN_SETTABILITY) {
    this.seed = seed;
  }

  private key(provider: string, option: "mode" | "model" | "thought_level", model: string | null): string {
    return option === "thought_level" ? `${provider}\u0000${option}\u0000${model ?? ""}` : `${provider}\u0000${option}`;
  }

  private seeded(provider: string, option: "mode" | "model" | "thought_level", model: string | null): boolean | undefined {
    const seeded = this.seed[provider]?.[option];
    if (typeof seeded === "boolean") return seeded;
    if (seeded !== undefined && model !== null && typeof seeded[model] === "boolean") return seeded[model];
    return undefined;
  }

  /** `true`, `false`, or undefined when nothing is known. */
  get(provider: string, option: "mode" | "model" | "thought_level", model: string | null = null): boolean | undefined {
    return this.learnt.get(this.key(provider, option, model)) ?? this.seeded(provider, option, model);
  }

  set(provider: string, option: "mode" | "model" | "thought_level", model: string | null, settable: boolean): void {
    this.learnt.set(this.key(provider, option, model), settable);
  }

  /** Learns from an agent snapshot what it can tell (the thought level of its current model). */
  observe(provider: string, catalog: ProviderCatalog | undefined, snapshot: { model?: string | null; thinkingOptionId?: string | null; effectiveThinkingOptionId?: string | null }): void {
    const model = snapshot.model ?? null;
    if (model === null || catalog === undefined) return;
    const levels = catalog.models.find((candidate) => candidate.id === model)?.thinkingOptions ?? [];
    if (levels.length === 0 || (snapshot.thinkingOptionId ?? null) !== null) return;
    // What is known in advance wins over a snapshot: only a "no route" refusal can undo a seeded true.
    if (this.seeded(provider, "thought_level", model) === true) return;
    this.set(provider, "thought_level", model, (snapshot.effectiveThinkingOptionId ?? null) !== null);
  }

  /** Learns from a setter's refusal: Paseo's "no route" text means not settable. Returns whether it was one. */
  refused(provider: string, option: "mode" | "model" | "thought_level", model: string | null, reason: string): boolean {
    if (!NO_ROUTE.test(reason)) return false;
    this.set(provider, option, model, false);
    return true;
  }
}

/** The values of an agent snapshot. */
export function valuesOf(agent: {
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
}): ConfigValues {
  return {
    model: agent.model ?? null,
    mode: agent.currentModeId ?? null,
    thinking: agent.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? null,
    autoAccept: agent.options?.auto_accept === true,
  };
}

/** The values a new session starts with: the default model, its default thinking option, the provider's default mode when known. */
export function defaultValues(catalog: ProviderCatalog): ConfigValues {
  const model = catalog.models.find((candidate) => candidate.isDefault) ?? catalog.models[0];
  return { model: model?.id ?? null, mode: catalog.defaultMode ?? null, thinking: defaultThinking(model), autoAccept: false };
}

export function defaultThinking(model: CatalogModel | undefined): string | null {
  const levels = model?.thinkingOptions ?? [];
  if (levels.length === 0) return null;
  return model?.defaultThinkingOptionId ?? levels.find((level) => level.isDefault)?.id ?? levels[0]!.id;
}

export interface BuildOptions {
  /** Whether the client advertised boolean config options. */
  readonly booleans: boolean;
}

/** Whether an option is offered for a session of `catalog.provider` with these values. */
export function offered(option: ConfigOptionId, catalog: ProviderCatalog, values: ConfigValues, settability: Settability, build: BuildOptions): boolean {
  switch (option) {
    case "model":
      return catalog.models.length > 0 && settability.get(catalog.provider, "model") !== false;
    case "mode":
      return catalog.modes.length > 0 && settability.get(catalog.provider, "mode") !== false;
    case "thought_level": {
      const levels = catalog.models.find((candidate) => candidate.id === values.model)?.thinkingOptions ?? [];
      return levels.length > 0 && settability.get(catalog.provider, "thought_level", values.model) !== false;
    }
    case "auto_accept":
      return build.booleans && catalog.autoAccept;
  }
}

/** The names the options show in a client (also used by messages that name an option). */
export const OPTION_NAMES: Record<"model" | "mode" | "thought_level" | "auto_accept", string> = {
  model: "Model",
  mode: "Mode",
  thought_level: "Thinking",
  auto_accept: "Auto Accept",
};

/** The ACP config options of a session. */
export function buildConfigOptions(catalog: ProviderCatalog, values: ConfigValues, settability: Settability, build: BuildOptions): SessionConfigOption[] {
  const options: SessionConfigOption[] = [];
  if (offered("model", catalog, values, settability, build)) {
    const current = values.model ?? defaultValues(catalog).model!;
    options.push({
      id: "model",
      name: OPTION_NAMES.model,
      category: "model",
      type: "select",
      currentValue: current,
      options: catalog.models.map((model) => ({ value: model.id, name: model.label, ...(model.description ? { description: model.description } : {}) })),
    });
  }
  if (offered("mode", catalog, values, settability, build)) {
    options.push({
      id: "mode",
      name: OPTION_NAMES.mode,
      category: "mode",
      type: "select",
      currentValue: values.mode ?? catalog.modes[0]!.id,
      options: catalog.modes.map((mode) => ({ value: mode.id, name: mode.label, ...(mode.description ? { description: mode.description } : {}) })),
    });
  }
  if (offered("thought_level", catalog, values, settability, build)) {
    const model = catalog.models.find((candidate) => candidate.id === values.model)!;
    const levels = model.thinkingOptions!;
    const current = values.thinking !== null && levels.some((level) => level.id === values.thinking) ? values.thinking : defaultThinking(model)!;
    options.push({
      id: "thought_level",
      name: OPTION_NAMES.thought_level,
      category: "thought_level",
      type: "select",
      currentValue: current,
      options: levels.map((level) => ({ value: level.id, name: level.label, ...(level.description ? { description: level.description } : {}) })),
    });
  }
  if (offered("auto_accept", catalog, values, settability, build)) {
    options.push({ id: "auto_accept", name: OPTION_NAMES.auto_accept, description: "Automatically approves permission prompts", type: "boolean", currentValue: values.autoAccept });
  }
  return options;
}

/** A provider the `Provider` option offers: Paseo's ID as the value, its label as the name. */
export interface ProviderChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** What the `Provider` option of a session shows: the providers to offer and the one selected (null: none yet). */
export interface ProviderOptionState {
  readonly providers: readonly ProviderChoice[];
  readonly selected: string | null;
}

/** The name of the `Provider` option's entry while no provider is chosen. */
export const NO_PROVIDER_CHOSEN = "No provider chosen";

/**
 * The `Provider` option: a new session lists every available provider until its first prompt (with
 * a "No provider chosen" entry selected while there is none); an open session lists only its own.
 */
export function providerOptionOf(state: ProviderOptionState): SessionConfigOption {
  return {
    id: "provider",
    name: "Provider",
    type: "select",
    currentValue: state.selected ?? "",
    options: [
      ...(state.selected === null ? [{ value: "", name: NO_PROVIDER_CHOSEN }] : []),
      ...state.providers.map((provider) => ({ value: provider.id, name: provider.label, ...(provider.description ? { description: provider.description } : {}) })),
    ],
  };
}

/** The values of a session whose provider is not chosen yet. */
export const NO_VALUES: ConfigValues = { model: null, mode: null, thinking: null, autoAccept: false };

/** ACP's `modes` for a session, when its mode is offered. */
export function buildModes(catalog: ProviderCatalog, values: ConfigValues, settability: Settability, build: BuildOptions): SessionModeState | null {
  if (!offered("mode", catalog, values, settability, build)) return null;
  return {
    currentModeId: values.mode ?? catalog.modes[0]!.id,
    availableModes: catalog.modes.map((mode) => ({ id: mode.id, name: mode.label, ...(mode.description ? { description: mode.description } : {}) })),
  };
}

/**
 * The values after a client picks `value` for `option` on a session not yet created. A model
 * change keeps the thought level only if the new model has it, else takes the new model's default.
 * Throws a message when the value is not one the option offers.
 */
export function chooseValue(catalog: ProviderCatalog, values: ConfigValues, option: ConfigOptionId, value: string | boolean): ConfigValues {
  const next = { ...values };
  switch (option) {
    case "model": {
      const model = catalog.models.find((candidate) => candidate.id === value);
      if (model === undefined) throw new Error(`${String(value)} is not one of the models of ${catalog.label ?? catalog.provider}`);
      next.model = model.id;
      if (!(model.thinkingOptions ?? []).some((level) => level.id === values.thinking)) next.thinking = defaultThinking(model);
      return next;
    }
    case "mode":
      if (!catalog.modes.some((mode) => mode.id === value)) throw new Error(`${String(value)} is not one of the modes of ${catalog.label ?? catalog.provider}`);
      next.mode = String(value);
      return next;
    case "thought_level": {
      const levels = catalog.models.find((candidate) => candidate.id === values.model)?.thinkingOptions ?? [];
      if (!levels.some((level) => level.id === value)) throw new Error(`${String(value)} is not a thinking option of the model ${values.model ?? "(none)"}`);
      next.thinking = String(value);
      return next;
    }
    case "auto_accept":
      next.autoAccept = value === true;
      return next;
  }
}

/** The value a snapshot shows for an option (to check that a set took). */
export function valueOf(values: ConfigValues, option: ConfigOptionId): string | boolean | null {
  switch (option) {
    case "model":
      return values.model;
    case "mode":
      return values.mode;
    case "thought_level":
      return values.thinking;
    case "auto_accept":
      return values.autoAccept;
  }
}

/**
 * The agent config a first prompt creates the agent with. The mode is passed whenever the bridge
 * showed one (the client's choice, else the provider's default mode, which Claude's snapshot gives
 * as `auto` although an agent made without a mode starts in `default`), so the mode shown before
 * the first prompt is the mode the agent has.
 */
export function creationConfig(
  catalog: ProviderCatalog,
  values: ConfigValues,
  chosen: ReadonlySet<ConfigOptionId>,
  settability: Settability,
): { provider: string; modeId?: string; thinkingOptionId?: string; options?: { auto_accept: true } } {
  // The mode shown is the known default, else the first mode, as `modeState` shows it.
  const shown = values.mode ?? catalog.modes[0]?.id ?? null;
  const modeShown = shown !== null && catalog.modes.some((mode) => mode.id === shown) && settability.get(catalog.provider, "mode") !== false;
  const thinkingKnown = settability.get(catalog.provider, "thought_level", values.model);
  const modeId = chosen.has("mode") ? values.mode : modeShown ? shown : null;
  return {
    provider: `${catalog.provider}/${values.model ?? "default"}`,
    ...(modeId !== null ? { modeId } : {}),
    ...(chosen.has("thought_level") && values.thinking !== null && thinkingKnown !== false ? { thinkingOptionId: values.thinking } : {}),
    ...(chosen.has("auto_accept") && values.autoAccept ? { options: { auto_accept: true as const } } : {}),
  };
}
