#!/usr/bin/env bun
// The fake ACP provider: a small, deterministic ACP agent that a scratch Paseo daemon runs as a
// custom provider (`extends: "acp"`), so the bridge's daemon tests go through Paseo's real ACP
// client and need no credentials.
//
// Adapted from acp-tui's fake-agent (https://github.com/FasterPHP/acp-tui, packages/fake-agent,
// Apache-2.0): the stdio wiring of `src/main.ts` and the idea of a turn chosen by a word in the
// prompt. Written again here, small, for what the bridge needs.
//
// The turn depends on the first of these words found in the prompt (case-insensitive):
//
//   tools       a thought, then `read`, `edit` (with a diff), `execute` (a command that exits 1,
//               with its output) and a plan, then a closing answer
//   permission  a pending `edit` call and a permission request with three options, two of them
//               allow options (a chooser): `yes` (allow_once), `yes-always` (allow_always) and
//               `no` (reject_once); the answer is reported in the closing message
//   held        one chunk, then waits for `session/cancel`
//   slow        a chunk a second for 20 s (`--slow-seconds`), ends early on `session/cancel`
//   fail        the prompt fails with a JSON-RPC error (`fake provider failure`)
//   usage       a thought and an answer, each in two chunks of one message, then a
//               `usage_update` (used 1234 of 200000, cost 0.05 USD), and the prompt response
//               carries token usage
//   otherwise   one answer: `Fake reply to: <prompt>`
//
// It never sends `terminal` content, whatever the client advertises.
//
// Options:
//   --log <file>        JSON lines: every request and notification received (the `initialize`
//                       request in full, so a test can read what the client advertised), every
//                       permission answer, every `$/cancel_request`
//   --sessions <file>   persist sessions in this JSON file and advertise `loadSession` and
//                       `sessionCapabilities.list`; `session/load` replays a session's updates
//   --slow-seconds <n>  the length of a `slow` turn (default 20)
//
// Only ACP protocol bytes go to stdout; diagnostics go to stderr or the log.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import {
  AgentSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

export const FAKE_PROVIDER_INFO = { name: "fake-provider", title: "Fake provider", version: "0.0.1" } as const;

interface Options {
  logPath?: string;
  sessionsPath?: string;
  slowSeconds: number;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { slowSeconds: 20 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`fake-provider: ${arg} needs a value`);
      return next;
    };
    if (arg === "--log") options.logPath = value();
    else if (arg === "--sessions") options.sessionsPath = value();
    else if (arg === "--slow-seconds") options.slowSeconds = Number(value());
    else throw new Error(`fake-provider: unknown option ${arg}`);
  }
  return options;
}

interface StoredSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string;
  updates: SessionUpdate[];
}

class SessionFile {
  private readonly sessions = new Map<string, StoredSession>();

  constructor(private readonly path: string | undefined) {
    if (path !== undefined && existsSync(path)) {
      const data = JSON.parse(readFileSync(path, "utf8")) as { sessions?: StoredSession[] };
      for (const session of data.sessions ?? []) this.sessions.set(session.sessionId, session);
    }
  }

  get persistent(): boolean {
    return this.path !== undefined;
  }

  get(sessionId: string): StoredSession | undefined {
    return this.sessions.get(sessionId);
  }

  all(): StoredSession[] {
    return [...this.sessions.values()];
  }

  put(session: StoredSession): void {
    this.sessions.set(session.sessionId, session);
    this.save();
  }

  save(): void {
    if (this.path === undefined) return;
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ sessions: this.all() }, null, 2));
    renameSync(temporary, this.path);
  }
}

class Log {
  constructor(private readonly path: string | undefined) {}

  record(event: string, data: unknown): void {
    if (this.path === undefined) return;
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, data })}\n`);
  }
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function chooseWord(text: string): "tools" | "permission" | "held" | "slow" | "fail" | "usage" | "reply" {
  const lower = text.toLowerCase();
  for (const word of ["tools", "permission", "held", "slow", "fail", "usage"] as const) {
    if (new RegExp(`\\b${word}\\b`).test(lower)) return word;
  }
  return "reply";
}

let sessionCounter = 0;

function createAgent(conn: AgentSideConnection, options: Options, log: Log, store: SessionFile): Agent {
  const turns = new Map<string, AbortController>();

  async function send(session: StoredSession, update: SessionUpdate): Promise<void> {
    session.updates.push(update);
    await conn.sessionUpdate({ sessionId: session.sessionId, update });
  }

  function text(messageId: string, value: string): SessionUpdate {
    return { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } };
  }

  async function toolsTurn(session: StoredSession, turn: number): Promise<void> {
    const id = (name: string) => `t${turn}-${name}`;
    await send(session, { sessionUpdate: "agent_thought_chunk", messageId: id("thought"), content: { type: "text", text: "Thinking about the files." } });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("read"),
      title: "Read README.md",
      kind: "read",
      status: "in_progress",
      locations: [{ path: `${session.cwd}/README.md` }],
      rawInput: { path: `${session.cwd}/README.md` },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("read"),
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "# Example\n" } }],
    });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("edit"),
      title: "Edit README.md",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: `${session.cwd}/README.md` }],
      rawInput: { path: `${session.cwd}/README.md` },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("edit"),
      status: "completed",
      content: [{ type: "diff", path: `${session.cwd}/README.md`, oldText: "# Example\n", newText: "# Example\n\nMore.\n" }],
    });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("execute"),
      title: "Run false",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "false", cwd: session.cwd },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("execute"),
      status: "failed",
      rawOutput: { output: "command failed\n", exitCode: 1 },
      content: [{ type: "content", content: { type: "text", text: "command failed\n" } }],
    });
    await send(session, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read the file", priority: "high", status: "completed" },
        { content: "Edit the file", priority: "medium", status: "completed" },
        { content: "Run the check", priority: "low", status: "in_progress" },
      ],
    });
    await send(session, text(id("answer"), "Done with the tools."));
  }

  async function permissionTurn(session: StoredSession, turn: number, signal: AbortSignal): Promise<void> {
    const toolCallId = `t${turn}-permission`;
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Write notes.txt",
      kind: "edit",
      status: "pending",
      locations: [{ path: `${session.cwd}/notes.txt` }],
      rawInput: { path: `${session.cwd}/notes.txt`, newText: "notes\n" },
    });
    const response = await conn.requestPermission({
      sessionId: session.sessionId,
      toolCall: { toolCallId, title: "Write notes.txt", kind: "edit", status: "pending" },
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "yes-always", name: "Yes, always", kind: "allow_always" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
    log.record("permission/response", response);
    if (signal.aborted) return;
    const outcome = response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
    const allowed = outcome === "yes" || outcome === "yes-always";
    await send(session, { sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed" });
    await send(session, text(`t${turn}-answer`, `Permission answer: ${outcome}`));
  }

  return {
    async initialize(params: InitializeRequest): Promise<InitializeResponse> {
      log.record("initialize", params);
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { ...FAKE_PROVIDER_INFO },
        agentCapabilities: {
          loadSession: store.persistent,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          ...(store.persistent ? { sessionCapabilities: { list: {} } } : {}),
        },
        authMethods: [],
      };
    },

    async authenticate(params) {
      log.record("authenticate", params);
      return {};
    },

    async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
      log.record("session/new", params);
      const sessionId = `fake-${process.pid}-${Date.now().toString(36)}-${++sessionCounter}`;
      store.put({ sessionId, cwd: params.cwd, title: null, updatedAt: new Date().toISOString(), updates: [] });
      return { sessionId };
    },

    async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
      log.record("session/load", params);
      const session = store.get(params.sessionId);
      if (session === undefined) throw RequestError.resourceNotFound(params.sessionId);
      for (const update of session.updates) {
        await conn.sessionUpdate({ sessionId: session.sessionId, update });
      }
      return {};
    },

    async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
      log.record("session/list", params);
      const sessions = store
        .all()
        .filter((session) => params.cwd == null || session.cwd === params.cwd)
        .map((session) => ({ sessionId: session.sessionId, cwd: session.cwd, title: session.title, updatedAt: session.updatedAt }));
      return { sessions };
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      log.record("session/prompt", { sessionId: params.sessionId, prompt: params.prompt, _meta: params._meta ?? null });
      const session = store.get(params.sessionId);
      if (session === undefined) throw RequestError.resourceNotFound(params.sessionId);
      const promptText = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
      session.updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
      session.title ??= promptText.slice(0, 50);
      const controller = new AbortController();
      turns.get(params.sessionId)?.abort();
      turns.set(params.sessionId, controller);
      const { signal } = controller;
      const turn = session.updates.filter((update) => update.sessionUpdate === "user_message_chunk").length;
      try {
        switch (chooseWord(promptText)) {
          case "tools":
            await toolsTurn(session, turn);
            break;
          case "permission":
            await permissionTurn(session, turn, signal);
            break;
          case "held":
            await send(session, text(`t${turn}-answer`, "Holding until cancelled."));
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
            break;
          case "slow":
            for (let second = 1; second <= options.slowSeconds && !signal.aborted; second++) {
              await send(session, text(`t${turn}-answer`, `chunk ${second} `));
              await sleep(1000, signal);
            }
            break;
          case "fail":
            throw new RequestError(-32603, "fake provider failure", { detail: "the fail word" });
          case "usage":
            await send(session, { sessionUpdate: "agent_thought_chunk", messageId: `t${turn}-thought`, content: { type: "text", text: "Counting " } });
            await send(session, { sessionUpdate: "agent_thought_chunk", messageId: `t${turn}-thought`, content: { type: "text", text: "the tokens." } });
            await send(session, text(`t${turn}-answer`, "Usage: "));
            await send(session, text(`t${turn}-answer`, "reported."));
            await send(session, { sessionUpdate: "usage_update", used: 1234, size: 200000, cost: { amount: 0.05, currency: "USD" } });
            return { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 34, totalTokens: 1234 } };
          case "reply":
            await send(session, text(`t${turn}-answer`, `Fake reply to: ${promptText}`));
            break;
        }
        return { stopReason: signal.aborted ? "cancelled" : "end_turn" };
      } finally {
        if (turns.get(params.sessionId) === controller) turns.delete(params.sessionId);
        session.updatedAt = new Date().toISOString();
        store.save();
      }
    },

    async cancel(params) {
      log.record("session/cancel", params);
      turns.get(params.sessionId)?.abort();
    },

    async setSessionMode(params) {
      log.record("session/set_mode", params);
      return {};
    },

    async extMethod(method, params) {
      log.record("ext/method", { method, params });
      throw RequestError.methodNotFound(method);
    },

    async extNotification(method, params) {
      log.record("ext/notification", { method, params });
    },
  };
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const log = new Log(options.logPath);
  const store = new SessionFile(options.sessionsPath);
  log.record("start", { argv: process.argv.slice(2), cwd: process.cwd() });

  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const wire = ndJsonStream(output, Bun.stdin.stream());
  // Records `$/cancel_request` and every method name as it arrives (the SDK handles the cancel
  // itself, so no agent method sees it).
  const stream = {
    writable: wire.writable,
    readable: wire.readable.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          const method = (message as { method?: unknown }).method;
          if (method === "$/cancel_request") log.record("$/cancel_request", (message as { params?: unknown }).params);
          controller.enqueue(message);
        },
      }),
    ),
  };
  const connection = new AgentSideConnection((conn) => createAgent(conn, options, log, store), stream);
  connection.closed
    .then(() => log.record("closed", {}))
    .catch((error: unknown) => console.error("fake-provider: connection closed with error", error));
}

if (import.meta.main) main();
