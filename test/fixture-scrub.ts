// Scrubs captured Paseo data so a fixture is the same on every machine and run: the paths of the
// run become placeholders, and the values Paseo or the fake provider makes up per run (agent IDs,
// epochs, request and subscription IDs, session IDs, server IDs, timestamps) become stable names
// numbered by first appearance. The structure is kept, so a mapping test reads the fixture as Paseo
// sent it.

export interface ScrubOptions {
  /** Exact strings to replace, longest first (paths of the run: the workspace, the home, the temp directory). */
  readonly paths: Record<string, string>;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const FAKE_SESSION = /fake-\d+-[a-z0-9]+-\d+/g;
const SERVER_ID = /srv_[A-Za-z0-9_-]+/g;
const WORKSPACE_ID = /wks_[0-9a-f]+/g;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

export class Scrubber {
  private readonly names = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private readonly paths: [string, string][];

  constructor(options: ScrubOptions) {
    this.paths = Object.entries(options.paths)
      .filter(([from]) => from !== "")
      .sort((a, b) => b[0].length - a[0].length);
  }

  /** A stable name for `value` in `kind`'s sequence (`agent-1`, `epoch-1`, ...). */
  name(kind: string, value: string): string {
    const key = `${kind}\u0000${value}`;
    let name = this.names.get(key);
    if (name === undefined) {
      const next = (this.counters.get(kind) ?? 0) + 1;
      this.counters.set(kind, next);
      name = `${kind}-${next}`;
      this.names.set(key, name);
    }
    return name;
  }

  /** Registers a value seen in the data under a kind, so every later occurrence gets its name. */
  register(kind: string, value: string | undefined | null): void {
    if (value) this.name(kind, value);
  }

  string(value: string): string {
    let out = value;
    for (const [from, to] of this.paths) out = out.split(from).join(to);
    for (const [key, name] of this.names) {
      const raw = key.slice(key.indexOf("\u0000") + 1);
      if (raw.length >= 6) out = out.split(raw).join(name);
    }
    out = out.replace(FAKE_SESSION, (match) => this.name("fake-session", match));
    out = out.replace(SERVER_ID, (match) => this.name("server", match));
    out = out.replace(WORKSPACE_ID, (match) => this.name("workspace", match));
    out = out.replace(UUID, (match) => this.name("uuid", match.toLowerCase()));
    out = out.replace(ISO_TIME, "2026-01-01T00:00:00.000Z");
    return out;
  }

  /** A deep copy of `value` with every string scrubbed and numeric wall-clock fields zeroed. */
  value<T>(value: T): T {
    return this.walk(value, undefined) as T;
  }

  private walk(value: unknown, key: string | undefined): unknown {
    if (typeof value === "string") return this.string(value);
    if (typeof value === "number") {
      if (key !== undefined && /^(at|timestamp|fetchedAt|createdAt|updatedAt|lastActivityAt|startedAt|pid)$/.test(key) && value > 1_000_000) return 0;
      return value;
    }
    if (Array.isArray(value)) return value.map((entry) => this.walk(entry, undefined));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[this.string(k)] = this.walk(v, k);
      return out;
    }
    return value;
  }
}
