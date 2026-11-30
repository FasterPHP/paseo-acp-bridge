// The config options built from discovery, and what `Settability` learns.
import { describe, expect, test } from "bun:test";
import { buildConfigOptions, buildModes, chooseValue, creationConfig, defaultValues, NO_PROVIDER_CHOSEN, NO_ROUTE, providerOptionOf, Settability, valuesOf, type ProviderCatalog } from "../src/config-options.ts";
import { decodeCursor, encodeCursor, sessionMeta } from "../src/session-handler.ts";

const catalog: ProviderCatalog = {
  provider: "fake",
  label: "Fake",
  models: [
    { id: "fast", label: "Fast", isDefault: true },
    {
      id: "deep",
      label: "Deep",
      isDefault: false,
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
      ],
      defaultThinkingOptionId: "high",
    },
  ],
  modes: [
    { id: "ask", label: "Ask" },
    { id: "code", label: "Code" },
  ],
  autoAccept: true,
};

const ids = (options: { id: string }[]) => options.map((option) => option.id);

describe("config options", () => {
  test("a new session: model with the default selected, mode, no thought level for a model without levels", () => {
    const values = defaultValues(catalog);
    const options = buildConfigOptions(catalog, values, new Settability(), { booleans: false });
    expect(ids(options)).toEqual(["model", "mode"]);
    expect(options[0]).toMatchObject({ type: "select", category: "model", currentValue: "fast" });
    expect(buildModes(catalog, values, new Settability(), { booleans: false })?.availableModes.map((mode) => mode.id)).toEqual(["ask", "code"]);
  });

  test("a model with levels offers them, the default selected; a model change takes the new model's default", () => {
    const deep = chooseValue(catalog, defaultValues(catalog), "model", "deep");
    expect(deep.thinking).toBe("high");
    const options = buildConfigOptions(catalog, deep, new Settability(), { booleans: false });
    expect(options.find((option) => option.id === "thought_level")).toMatchObject({ currentValue: "high", options: [{ value: "low" }, { value: "high" }] });
    expect(chooseValue(catalog, deep, "model", "fast").thinking).toBeNull();
    expect(() => chooseValue(catalog, deep, "model", "bogus")).toThrow("bogus is not one of the models of Fake");
    expect(() => chooseValue(catalog, deep, "thought_level", "medium")).toThrow();
  });

  test("auto_accept only for a client with boolean config options", () => {
    const values = defaultValues(catalog);
    expect(ids(buildConfigOptions(catalog, values, new Settability(), { booleans: true }))).toEqual(["model", "mode", "auto_accept"]);
  });

  test("nothing listed, nothing offered", () => {
    const empty: ProviderCatalog = { provider: "plain", models: [], modes: [], autoAccept: false };
    expect(buildConfigOptions(empty, defaultValues(empty), new Settability(), { booleans: true })).toEqual([]);
    expect(buildModes(empty, defaultValues(empty), new Settability(), { booleans: true })).toBeNull();
  });

  test("Settability learns the thought level from a snapshot: an effective level with none asked for is settable, none is not", () => {
    const settability = new Settability();
    expect(settability.get("fake", "thought_level", "deep")).toBeUndefined();
    settability.observe("fake", catalog, { model: "deep", thinkingOptionId: null, effectiveThinkingOptionId: "high" });
    expect(settability.get("fake", "thought_level", "deep")).toBe(true);
    const legacy = new Settability();
    legacy.observe("fake", catalog, { model: "deep", thinkingOptionId: null, effectiveThinkingOptionId: null });
    expect(legacy.get("fake", "thought_level", "deep")).toBe(false);
    const deep = chooseValue(catalog, defaultValues(catalog), "model", "deep");
    expect(ids(buildConfigOptions(catalog, deep, legacy, { booleans: false }))).toEqual(["model", "mode"]);
    // A level asked for says nothing (Paseo records it whether or not it can set it).
    const asked = new Settability();
    asked.observe("fake", catalog, { model: "deep", thinkingOptionId: "low", effectiveThinkingOptionId: "low" });
    expect(asked.get("fake", "thought_level", "deep")).toBeUndefined();
  });

  test("Claude's null effective level right after creation keeps the thought level offered; the fake's legacy shape still drops it", () => {
    const claude: ProviderCatalog = { ...catalog, provider: "claude", label: "Claude" };
    const settability = new Settability();
    settability.observe("claude", claude, { model: "deep", thinkingOptionId: null, effectiveThinkingOptionId: null });
    expect(settability.get("claude", "thought_level", "deep")).toBe(true);
    const deep = chooseValue(claude, defaultValues(claude), "model", "deep");
    expect(ids(buildConfigOptions(claude, deep, settability, { booleans: false }))).toEqual(["model", "mode", "thought_level"]);
    // Only a no-route refusal turns a seeded true off.
    expect(settability.refused("claude", "thought_level", "deep", "claude does not expose ACP thought-level selection")).toBe(true);
    expect(settability.get("claude", "thought_level", "deep")).toBe(false);
    // The fake has no seed: unchanged.
    const legacy = new Settability();
    legacy.observe("fake", catalog, { model: "deep", thinkingOptionId: null, effectiveThinkingOptionId: null });
    expect(legacy.get("fake", "thought_level", "deep")).toBe(false);
  });

  test("Settability learns from Paseo's no-route refusals only, and takes a seed per provider", () => {
    const settability = new Settability();
    expect(settability.refused("fake", "thought_level", "deep", "Invalid params")).toBe(false);
    expect(settability.get("fake", "thought_level", "deep")).toBeUndefined();
    expect(settability.refused("fake", "thought_level", "deep", "acp does not expose ACP thought-level selection")).toBe(true);
    expect(settability.get("fake", "thought_level", "deep")).toBe(false);
    expect(settability.get("fake", "thought_level", "fast")).toBeUndefined();
    for (const text of ["acp does not expose ACP mode switching", "acp does not expose ACP model selection"]) expect(NO_ROUTE.test(text)).toBe(true);
    const seeded = new Settability({ claude: { mode: true, thought_level: { opus: true } } });
    expect(seeded.get("claude", "mode")).toBe(true);
    expect(seeded.get("claude", "thought_level", "opus")).toBe(true);
    expect(seeded.get("claude", "thought_level", "haiku")).toBeUndefined();
  });

  test("values of a snapshot", () => {
    expect(valuesOf({ model: "deep", currentModeId: "ask", thinkingOptionId: null, effectiveThinkingOptionId: "high", options: { auto_accept: true } })).toEqual({ model: "deep", mode: "ask", thinking: "high", autoAccept: true });
  });
});

describe("creation parameters", () => {
  const claude: ProviderCatalog = { ...catalog, provider: "claude", defaultMode: "auto", modes: [{ id: "default", label: "Always Ask" }, { id: "auto", label: "Auto" }] };

  test("the mode shown before the first prompt is passed at creation, though the client chose nothing", () => {
    const values = defaultValues(claude);
    expect(values.mode).toBe("auto");
    expect(creationConfig(claude, values, new Set(), new Settability())).toEqual({ provider: "claude/fast", modeId: "auto" });
  });

  test("with no known default the first mode, which is the one shown, is passed at creation", () => {
    const first = catalog.modes[0]!.id;
    expect(defaultValues(catalog).mode).toBeNull();
    expect(creationConfig(catalog, defaultValues(catalog), new Set(), new Settability())).toEqual({ provider: "fake/fast", modeId: first });
  });

  test("a chosen mode is passed; with no mode shown nothing is passed", () => {
    const chosen = chooseValue(claude, defaultValues(claude), "mode", "default");
    expect(creationConfig(claude, chosen, new Set(["mode"]), new Settability()).modeId).toBe("default");
    const modeless: ProviderCatalog = { ...catalog, modes: [] };
    expect(creationConfig(modeless, defaultValues(modeless), new Set(), new Settability())).toEqual({ provider: "fake/fast" });
    // A mode the bridge did not show (not settable) is not passed either.
    const refused = new Settability();
    refused.set("claude", "mode", null, false);
    expect(creationConfig(claude, defaultValues(claude), new Set(), refused)).toEqual({ provider: "claude/fast" });
  });

  test("a thought level and auto accept are passed only when chosen", () => {
    const deep = chooseValue(claude, defaultValues(claude), "model", "deep");
    expect(creationConfig(claude, deep, new Set(), new Settability()).thinkingOptionId).toBeUndefined();
    const high = chooseValue(claude, deep, "thought_level", "low");
    expect(creationConfig(claude, high, new Set(["thought_level"]), new Settability()).thinkingOptionId).toBe("low");
  });
});

describe("session list cursor and metadata", () => {
  test("the cursor wraps Paseo's and refuses one the bridge did not give", () => {
    expect(decodeCursor(encodeCursor("daemon-cursor"))).toBe("daemon-cursor");
    expect(decodeCursor(undefined)).toBeUndefined();
    expect(() => decodeCursor("not a cursor")).toThrow();
  });

  test("_meta.paseo of a session", () => {
    expect(sessionMeta({ agentId: "a1", provider: "fake", status: "new", model: "fast", workspace: { id: "wks_1", name: "app" } }, { serverId: "srv_1", host: "127.0.0.1:16701" }, "Fake")).toEqual({
      paseo: { agentId: "a1", serverId: "srv_1", provider: "fake", status: "new", host: "127.0.0.1:16701", workspace: { id: "wks_1", name: "app" }, runtime: { provider: "fake", label: "Fake", model: "fast" } },
    });
  });
});

describe("the Provider option", () => {
  const providers = [
    { id: "fake", label: "Fake" },
    { id: "fake2", label: "Fake two", description: "The second fake" },
  ];

  test("a new session lists every provider by label, the chosen one selected", () => {
    expect(providerOptionOf({ providers, selected: "fake" })).toEqual({
      id: "provider",
      name: "Provider",
      type: "select",
      currentValue: "fake",
      options: [
        { value: "fake", name: "Fake" },
        { value: "fake2", name: "Fake two", description: "The second fake" },
      ],
    });
  });

  test("with none chosen, a 'No provider chosen' entry is selected", () => {
    const option = providerOptionOf({ providers, selected: null }) as { currentValue: string; options: { value: string; name: string }[] };
    expect(option.currentValue).toBe("");
    expect(option.options.map((choice) => choice.value)).toEqual(["", "fake", "fake2"]);
    expect(option.options[0]).toEqual({ value: "", name: NO_PROVIDER_CHOSEN });
  });

  test("sessionMeta leaves out provider and runtime while no provider is chosen", () => {
    const meta = sessionMeta({ agentId: "a", provider: null, status: "new" }, { serverId: "s", host: "h" }, undefined).paseo as Record<string, unknown>;
    expect(meta).toEqual({ agentId: "a", serverId: "s", status: "new", host: "h" });
  });
});
