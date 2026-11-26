// The bridge's debug log: off unless `--debug` or `PASEO_ACP_BRIDGE_DEBUG=1`, one line a message on
// stderr (stdout is the ACP stream). Every line is passed through `redact` first, so a password or
// credential the bridge knows of never reaches the log.

/** Replaces each secret in `text` with `[redacted]`. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join("[redacted]");
  return out;
}

/** One line of untrusted text for a message: control characters removed, at most `max` characters. */
export function sanitiseLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

/** The last non-empty line of a program's output, sanitised. */
export function lastLine(text: string, max = 300): string {
  const lines = text.split(/\r?\n/).map((line) => sanitiseLine(line, max)).filter((line) => line !== "");
  return lines.at(-1) ?? "";
}

// No TypeScript parameter properties in src/: the bridge also runs under Node's type stripping.
export class DebugLog {
  readonly enabled: boolean;
  private readonly secrets: () => readonly string[];
  private readonly write: (line: string) => void;

  constructor(enabled: boolean, secrets: () => readonly string[] = () => [], write: (line: string) => void = (line) => void process.stderr.write(line)) {
    this.enabled = enabled;
    this.secrets = secrets;
    this.write = write;
  }

  log(message: string, data?: unknown): void {
    if (!this.enabled) return;
    let line = `paseo-acp-bridge: ${message}`;
    if (data !== undefined) {
      try {
        line += ` ${JSON.stringify(data)}`;
      } catch {
        line += " [unserialisable]";
      }
    }
    this.write(`${redact(line, this.secrets())}\n`);
  }
}
