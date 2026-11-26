// A cuttable TCP proxy: forwards every connection on 127.0.0.1:<port> to a target, and on `cut(ms)`
// destroys every open connection and stops listening (new connections are refused) until the cut
// ends, when it listens on the same port again. The bridge is pointed at it with `--host`, so a
// test can cut the bridge's link to a scratch daemon while the daemon and other clients go on.
//
// `stall(direction)` swallows what flows one way while the connections stay open, so a test can
// lose a request (`up`: the daemon never receives what the client writes) or only its answer
// (`down`: the daemon acts, the client hears nothing) and then cut. A stall ends with the next cut;
// the bytes swallowed are lost, so a stalled connection is only fit to be cut.
import { createConnection, createServer, type Server, type Socket } from "node:net";

export interface CutProxyOptions {
  /** `host:port` to forward to. */
  readonly target: string;
  /** A fixed port; else one the system chooses. */
  readonly port?: number;
}

function splitHostPort(value: string): { host: string; port: number } {
  const index = value.lastIndexOf(":");
  return { host: value.slice(0, index), port: Number(value.slice(index + 1)) };
}

export class CutProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private cutTimer: ReturnType<typeof setTimeout> | undefined;
  private cutEnded: Promise<void> | undefined;
  private closed = false;
  /** Connections accepted so far (for tests). */
  accepted = 0;
  private stalled: "up" | "down" | null = null;
  /** Bytes swallowed by the current (or last) stall. */
  swallowed = 0;

  private constructor(
    private readonly target: { host: string; port: number },
    public port: number,
  ) {}

  static async start(options: CutProxyOptions): Promise<CutProxy> {
    const proxy = new CutProxy(splitHostPort(options.target), options.port ?? 0);
    await proxy.startListening();
    return proxy;
  }

  /** `127.0.0.1:<port>`, for `--host`. */
  get listen(): string {
    return `127.0.0.1:${this.port}`;
  }

  get isCut(): boolean {
    return this.cutTimer !== undefined;
  }

  private startListening(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((client) => this.forward(client));
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (address && typeof address === "object") this.port = address.port;
        this.server = server;
        resolve();
      });
    });
  }

  private forward(client: Socket): void {
    this.accepted++;
    const upstream = createConnection(this.target);
    this.sockets.add(client);
    this.sockets.add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", drop);
    upstream.on("close", drop);
    client.on("data", (chunk: Buffer) => {
      if (this.stalled === "up") this.swallowed += chunk.length;
      else upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (this.stalled === "down") this.swallowed += chunk.length;
      else client.write(chunk);
    });
  }

  /**
   * Swallows everything sent from now on in one direction: `up` from the client to the target,
   * `down` from the target to the client. The connections stay open until the next `cut`.
   */
  stall(direction: "up" | "down"): void {
    this.stalled = direction;
    this.swallowed = 0;
  }

  private dropAll(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  private stopListening(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    return server ? new Promise((resolve) => server.close(() => resolve())) : Promise.resolve();
  }

  /**
   * Cuts the link for `ms` milliseconds: open connections are destroyed at once and new ones are
   * refused until the end. Resolves when the cut has begun; `restored()` resolves when it ends.
   */
  async cut(ms: number): Promise<void> {
    if (this.closed) throw new Error("the proxy is closed");
    if (this.isCut) throw new Error("the proxy is already cut");
    const stopped = this.stopListening();
    this.dropAll();
    this.stalled = null;
    await stopped;
    this.cutEnded = new Promise((resolve, reject) => {
      this.cutTimer = setTimeout(() => {
        this.cutTimer = undefined;
        if (this.closed) return resolve();
        this.startListening().then(resolve, reject);
      }, ms);
    });
  }

  /** Resolves when the current cut (if any) has ended and the proxy listens again. */
  restored(): Promise<void> {
    return this.cutEnded ?? Promise.resolve();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.cutTimer !== undefined) {
      clearTimeout(this.cutTimer);
      this.cutTimer = undefined;
    }
    this.dropAll();
    await this.stopListening();
  }
}
