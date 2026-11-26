// "Mobile": a second Paseo client for tests and manual runs, standing in for Paseo Desktop or the
// phone. It connects to a daemon through the bridge's own adapter (so the internal `cancelAgent`
// stays in one module), subscribes to agents' timelines, prompts, answers permissions by action ID,
// cancels, and records (and with `--print`, prints) every event it sees.
//
// As a command, one action per run (the daemon target as for the bridge: --home or --host):
//   bun test/mobile-client.ts --home <h> list
//   bun test/mobile-client.ts --home <h> create <cwd> [provider/model]   (default fake/default)
//   bun test/mobile-client.ts --home <h> watch <agentId> [seconds]
//   bun test/mobile-client.ts --home <h> prompt <agentId> <text> [--steer]
//   bun test/mobile-client.ts --home <h> answer <agentId> <requestId> <actionId>
//   bun test/mobile-client.ts --home <h> cancel <agentId>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";

export interface MobileEvent {
  readonly at: number;
  readonly agentId: string;
  /** The timeline subscription's message: `agent_stream` payloads, `replacement`, `subscription_restored`, `error`. */
  readonly message: Record<string, unknown> & { event: { type: string } & Record<string, unknown> };
}

export interface PermissionAction {
  readonly id: string;
  readonly label: string;
  readonly behavior: "allow" | "deny";
}

export interface SeenPermission {
  readonly agentId: string;
  readonly requestId: string;
  readonly actions: PermissionAction[];
}

function readCredential(home: string): string | undefined {
  const path = join(home, "local-credential");
  if (!existsSync(path)) return undefined;
  const token = readFileSync(path, "utf8").trim();
  return token === "" ? undefined : token;
}

export class MobileClient {
  readonly events: MobileEvent[] = [];
  private readonly unsubscribes: (() => void)[] = [];
  private readonly waiters = new Set<() => void>();
  print = false;

  private constructor(readonly connection: PaseoConnection) {}

  /** Connects to `endpoint`, with the home's `local-credential` when a home is given. */
  static async connect(options: { endpoint: string; home?: string; password?: string }): Promise<MobileClient> {
    const home = options.home;
    const connection = await connect({
      endpoint: options.endpoint,
      ...(options.password ? { password: options.password } : {}),
      ...(home ? { localCredential: () => readCredential(home) } : {}),
      clientId: `mobile-${crypto.randomUUID()}`,
      connectTimeoutMs: 5000,
    });
    return new MobileClient(connection);
  }

  get api() {
    return this.connection.api;
  }

  /** Subscribes to an agent's live timeline events; resolves once the subscription is ready. */
  async watch(agentId: string): Promise<void> {
    const handle = this.api.agents.ref(agentId);
    const subscription = handle.timeline.subscribe((message) => {
      const event = { at: Date.now(), agentId, message: message as MobileEvent["message"] };
      this.events.push(event);
      if (this.print) console.log(JSON.stringify(event));
      for (const waiter of [...this.waiters]) waiter();
    });
    this.unsubscribes.push(() => subscription());
    await (subscription as unknown as { ready?: Promise<void> }).ready;
  }

  /** Creates an agent in the workspace of `cwd`, with `provider` in `provider/model` form. */
  async create(cwd: string, provider = "fake/default", title?: string): Promise<string> {
    const workspace = await this.api.workspaces.open(cwd);
    const agent = await workspace.agents.create({ config: { provider }, ...(title ? { title } : {}) });
    return agent.id;
  }

  /** Sends a prompt; Paseo's default for a human sender interrupts a running turn, so tests say which they mean. */
  async prompt(agentId: string, text: string, options: { activeTurnBehavior?: "interrupt" | "steer"; messageId?: string } = {}): Promise<void> {
    await this.api.agents.ref(agentId).send(text, {
      activeTurnBehavior: options.activeTurnBehavior ?? "interrupt",
      ...(options.messageId ? { messageId: options.messageId } : {}),
    });
  }

  /** Answers a permission request with the exact action, its behaviour taken from the request. */
  async answer(agentId: string, requestId: string, actionId: string): Promise<void> {
    const seen = this.permissions(agentId).find((permission) => permission.requestId === requestId);
    let behavior = seen?.actions.find((action) => action.id === actionId)?.behavior;
    if (behavior === undefined) {
      const handle = this.api.agents.ref(agentId);
      await handle.refresh();
      const pending = handle.pendingPermissions?.find((request) => request.id === requestId);
      behavior = pending?.actions?.find((action) => action.id === actionId)?.behavior;
    }
    if (behavior === undefined) throw new Error(`no action ${actionId} on permission ${requestId}`);
    await this.api.agents.ref(agentId).respondToPermission({ requestId, response: { behavior, selectedActionId: actionId } });
  }

  cancel(agentId: string): Promise<void> {
    return this.connection.cancelAgent(agentId);
  }

  /** The `agent_stream` events of an agent, by event type. */
  streamEvents(agentId: string, type?: string): MobileEvent[] {
    return this.events.filter((event) => event.agentId === agentId && (type === undefined || event.message.event.type === type));
  }

  /** The permission requests seen on an agent's timeline. */
  permissions(agentId: string): SeenPermission[] {
    return this.streamEvents(agentId, "permission_requested").map((event) => {
      const request = event.message.event.request as { id: string; actions?: PermissionAction[] };
      return { agentId, requestId: request.id, actions: request.actions ?? [] };
    });
  }

  /** The assistant text of an agent's timeline items, joined. */
  assistantText(agentId: string): string {
    return this.streamEvents(agentId, "timeline")
      .map((event) => event.message.event.item as { type: string; text?: string })
      .filter((item) => item.type === "assistant_message")
      .map((item) => item.text ?? "")
      .join("");
  }

  waitFor<T>(check: () => T | undefined, timeoutMs = 15_000, what = "a condition"): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const value = check();
        if (value === undefined) return;
        this.waiters.delete(attempt);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(attempt);
        reject(new Error(`mobile: timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      this.waiters.add(attempt);
      attempt();
    });
  }

  /** Waits for an event of `type` on an agent, after the first `after` events of that type. */
  waitForEvent(agentId: string, type: string, after = 0, timeoutMs = 15_000): Promise<MobileEvent> {
    return this.waitFor(() => this.streamEvents(agentId, type)[after], timeoutMs, `${type} on ${agentId}`);
  }

  async close(): Promise<void> {
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    await this.connection.close();
  }
}

function endpointOf(home: string): string {
  const pid = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { listen?: string };
  if (!pid.listen) throw new Error(`${home}/paseo.pid publishes no listen address`);
  return pid.listen;
}

async function command(argv: string[]): Promise<number> {
  let home: string | undefined;
  let host: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--home") home = argv[++i];
    else if (argv[i] === "--host") host = argv[++i];
    else rest.push(argv[i]!);
  }
  home ??= host === undefined ? process.env.PASEO_HOME : undefined;
  if (home === undefined && host === undefined) {
    console.error("mobile: give --home <dir> or --host <host:port> (or set PASEO_HOME)");
    return 2;
  }
  const mobile = await MobileClient.connect({ endpoint: host ?? endpointOf(home!), ...(home ? { home } : {}), ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
  mobile.print = true;
  try {
    const [verb, ...args] = rest;
    switch (verb) {
      case "list": {
        const result = await mobile.api.agents.list();
        for (const entry of result.entries) console.log(JSON.stringify({ id: entry.agent.id, provider: entry.agent.provider, cwd: entry.agent.cwd, status: entry.agent.status, title: entry.agent.title }));
        return 0;
      }
      case "create":
        console.log(await mobile.create(args[0]!, args[1]));
        return 0;
      case "watch":
        await mobile.watch(args[0]!);
        await Bun.sleep(Number(args[1] ?? 60) * 1000);
        return 0;
      case "prompt":
        await mobile.watch(args[0]!);
        await mobile.prompt(args[0]!, args[1]!, { activeTurnBehavior: args.includes("--steer") ? "steer" : "interrupt" });
        await mobile.waitFor(() => mobile.events.find((e) => ["turn_completed", "turn_failed", "turn_canceled"].includes(e.message.event.type)), 120_000, "the end of the turn");
        return 0;
      case "answer":
        await mobile.answer(args[0]!, args[1]!, args[2]!);
        return 0;
      case "cancel":
        await mobile.cancel(args[0]!);
        return 0;
      default:
        console.error("mobile: list | create <cwd> [provider/model] | watch <agentId> [seconds] | prompt <agentId> <text> [--steer] | answer <agentId> <requestId> <actionId> | cancel <agentId>");
        return 2;
    }
  } finally {
    await mobile.close();
  }
}

if (import.meta.main) {
  process.exit(await command(process.argv.slice(2)));
}
