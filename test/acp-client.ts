// An ACP test client: spawns an ACP agent (the bridge, or the fake provider directly), and records
// every message the agent sends in order: session updates, extension notifications such as
// `_paseo/*`, requests such as `session/request_permission`, and `$/cancel_request`. It answers
// permission requests by a policy (an option ID, `cancelled`, a function, or `manual`, where the
// test answers later), and can play the part of a client that answers "start" by calling
// `_paseo/daemon/start` when `initialize` says the daemon is unreachable and startable.
//
// It never answers on its own for a request the agent withdrew: a `$/cancel_request` for an open
// permission resolves it as `cancelled`, and the record keeps both.
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Client,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { Subprocess } from "bun";

/** One message from the agent, in arrival order. */
export type Received =
  | { kind: "update"; at: number; params: SessionNotification }
  | { kind: "notification"; at: number; method: string; params: unknown }
  | { kind: "request"; at: number; id: string | number; method: string; params: unknown }
  | { kind: "cancel_request"; at: number; requestId: string | number | undefined };

export type PermissionPolicy =
  | { kind: "option"; optionId: string }
  | { kind: "cancelled" }
  | { kind: "manual" }
  | { kind: "function"; answer: (request: RequestPermissionRequest) => RequestPermissionResponse | Promise<RequestPermissionResponse> };

export interface PendingPermission {
  readonly jsonRpcId: string | number | undefined;
  readonly request: RequestPermissionRequest;
  readonly settled: Promise<RequestPermissionResponse>;
  answer(optionId: string): void;
  cancel(): void;
}

export interface AcpTestClientOptions {
  /** The command and its arguments. */
  command: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  permission?: PermissionPolicy;
  /** Called with each stderr chunk (it is also kept in `stderr`). */
  onStderr?: (text: string) => void;
}

export class AcpTestClient {
  readonly received: Received[] = [];
  readonly pending: PendingPermission[] = [];
  stderr = "";
  permission: PermissionPolicy;
  readonly connection: ClientSideConnection;
  readonly process: Subprocess<"pipe", "pipe", "pipe">;
  private readonly waiters = new Set<() => void>();
  /** The JSON-RPC IDs of permission requests not yet handed to the handler, in arrival order. */
  private readonly openRequests: (string | number)[] = [];
  private readonly withdrawn = new Set<string | number>();
  /** The permission requests `nextPermission` has returned. */
  private readonly handedOut = new Set<PendingPermission>();

  private constructor(options: AcpTestClientOptions) {
    this.permission = options.permission ?? { kind: "cancelled" };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env ?? process.env)) if (value !== undefined) env[key] = value;
    const child = Bun.spawn(options.command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, ...(options.cwd ? { cwd: options.cwd } : {}) });
    this.process = child;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        const text = decoder.decode(chunk, { stream: true });
        this.stderr += text;
        options.onStderr?.(text);
      }
    })();
    const input = new WritableStream<Uint8Array>({
      write: (chunk) => {
        child.stdin.write(chunk);
        child.stdin.flush();
      },
      close: () => {
        child.stdin.end();
      },
    });
    const wire = ndJsonStream(input, child.stdout as unknown as ReadableStream<Uint8Array>);
    const stream = {
      writable: wire.writable,
      readable: wire.readable.pipeThrough(
        new TransformStream({
          transform: (message, controller) => {
            this.tap(message as Record<string, unknown>);
            controller.enqueue(message);
          },
        }),
      ),
    };
    this.connection = new ClientSideConnection(() => this.handlers(), stream);
    // A closed connection is expected when the agent exits; requests still open reject on their own.
    void (this.connection as { closed?: Promise<unknown> }).closed?.catch(() => undefined);
  }

  static spawn(options: AcpTestClientOptions): AcpTestClient {
    return new AcpTestClient(options);
  }

  private tap(message: Record<string, unknown>): void {
    const at = Date.now();
    const method = typeof message.method === "string" ? message.method : undefined;
    if (method === undefined) return; // a response to one of our requests
    if (method === "$/cancel_request") {
      const requestId = (message.params as { requestId?: string | number } | undefined)?.requestId;
      this.received.push({ kind: "cancel_request", at, requestId });
      if (requestId !== undefined) this.withdrawn.add(requestId);
      const pending = this.pending.find((entry) => entry.jsonRpcId === requestId);
      pending?.cancel();
    } else if ("id" in message && message.id !== undefined && message.id !== null) {
      const id = message.id as string | number;
      this.received.push({ kind: "request", at, id, method, params: message.params });
      if (method === "session/request_permission") this.openRequests.push(id);
    } else if (method !== "session/update") {
      this.received.push({ kind: "notification", at, method, params: message.params });
    }
    this.wake();
  }

  private handlers(): Client {
    return {
      requestPermission: (params) => this.onPermission(params),
      sessionUpdate: (params) => {
        this.received.push({ kind: "update", at: Date.now(), params });
        this.wake();
      },
      extNotification: () => undefined,
      extMethod: async (method) => {
        throw new Error(`the test client has no method ${method}`);
      },
    };
  }

  private onPermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    // The SDK calls the handler in arrival order, so the first ID not yet handed out is this request's.
    const jsonRpcId = this.openRequests.shift();
    let resolve!: (response: RequestPermissionResponse) => void;
    const settled = new Promise<RequestPermissionResponse>((done) => (resolve = done));
    let done = false;
    const finish = (response: RequestPermissionResponse) => {
      if (done) return;
      done = true;
      resolve(response);
      this.wake();
    };
    const entry: PendingPermission = {
      jsonRpcId,
      request,
      settled,
      answer: (optionId) => finish({ outcome: { outcome: "selected", optionId } }),
      cancel: () => finish({ outcome: { outcome: "cancelled" } }),
    };
    this.pending.push(entry);
    this.wake();
    const policy = this.permission;
    if (jsonRpcId !== undefined && this.withdrawn.has(jsonRpcId)) entry.cancel();
    else if (policy.kind === "option") entry.answer(policy.optionId);
    else if (policy.kind === "cancelled") entry.cancel();
    else if (policy.kind === "function") void Promise.resolve(policy.answer(request)).then(finish);
    return settled;
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  /** Resolves with the first value `check` returns that is not undefined; rejects after `timeoutMs`. */
  waitFor<T>(check: () => T | undefined, timeoutMs = 10_000, what = "a condition"): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = (): boolean => {
        const value = check();
        if (value === undefined) return false;
        this.waiters.delete(waiter);
        clearTimeout(timer);
        clearInterval(poll);
        resolve(value);
        return true;
      };
      const waiter = () => void attempt();
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        clearInterval(poll);
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}; stderr: ${this.stderr.slice(-2000)}`));
      }, timeoutMs);
      const poll = setInterval(waiter, 100);
      this.waiters.add(waiter);
      attempt();
    });
  }

  /** The session updates received, optionally for one session. */
  updates(sessionId?: string): SessionNotification[] {
    return this.received.flatMap((entry) => (entry.kind === "update" && (sessionId === undefined || entry.params.sessionId === sessionId) ? [entry.params] : []));
  }

  /** The notifications with a method other than `session/update` (for example `_paseo/turn`). */
  notifications(method?: string): { method: string; params: unknown }[] {
    return this.received.flatMap((entry) => (entry.kind === "notification" && (method === undefined || entry.method === method) ? [{ method: entry.method, params: entry.params }] : []));
  }

  /** The text of every agent message chunk, joined, optionally for one session. */
  agentText(sessionId?: string): string {
    return this.updates(sessionId)
      .map((update) => (update.update.sessionUpdate === "agent_message_chunk" && update.update.content.type === "text" ? update.update.content.text : ""))
      .join("");
  }

  /** Waits for the next permission request not yet returned by an earlier call. */
  nextPermission(timeoutMs = 10_000): Promise<PendingPermission> {
    return this.waitFor(() => this.pending.find((entry) => !this.handedOut.has(entry)), timeoutMs, "a permission request").then((entry) => {
      this.handedOut.add(entry);
      return entry;
    });
  }

  initialize(): Promise<InitializeResponse> {
    return this.connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "acp-test-client", version: "0.0.0" },
    });
  }

  /**
   * Initialises, and when `_meta.paseo.daemon` says the daemon is unreachable and startable,
   * answers "start" as a native client would: calls `_paseo/daemon/start` and returns its answer.
   */
  async initializeAnsweringStart(): Promise<{ initialize: InitializeResponse; started?: Record<string, unknown> }> {
    const initialize = await this.initialize();
    const daemon = (initialize.agentCapabilities?._meta as { paseo?: { daemon?: { state?: string; startable?: boolean } } } | undefined)?.paseo?.daemon;
    if (daemon?.state === "unreachable" && daemon.startable === true) {
      const started = await this.connection.extMethod("_paseo/daemon/start", {});
      return { initialize, started };
    }
    return { initialize };
  }

  /** Closes stdin (the client leaves) and waits for the agent to exit, killing it after `timeoutMs`. */
  async close(timeoutMs = 5000): Promise<number | null> {
    try {
      this.process.stdin.end();
    } catch {
      // already closed
    }
    const exited = await Promise.race([this.process.exited, Bun.sleep(timeoutMs).then(() => undefined)]);
    if (exited === undefined) {
      this.process.kill("SIGKILL");
      await this.process.exited;
      return null;
    }
    return exited;
  }
}
