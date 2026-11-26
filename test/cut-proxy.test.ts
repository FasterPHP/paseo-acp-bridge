import { afterEach, expect, test } from "bun:test";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { CutProxy } from "./cut-proxy.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An echo server on a free port. */
async function echo(): Promise<{ port: number; server: Server }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as { port: number }).port, server };
}

function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function roundTrip(socket: Socket, text: string): Promise<string> {
  return new Promise((resolve) => {
    socket.once("data", (data) => resolve(data.toString()));
    socket.write(text);
  });
}

test("forwards, closes open sockets on a cut, refuses new ones until it ends, then forwards again", async () => {
  const { port } = await echo();
  const proxy = await CutProxy.start({ target: `127.0.0.1:${port}` });
  cleanups.push(() => proxy.close());

  const before = await connect(proxy.port);
  expect(await roundTrip(before, "one")).toBe("one");
  const closed = new Promise<void>((resolve) => before.once("close", () => resolve()));

  await proxy.cut(400);
  expect(proxy.isCut).toBe(true);
  await closed;
  expect(before.destroyed).toBe(true);
  await expect(connect(proxy.port)).rejects.toMatchObject({ code: "ECONNREFUSED" });

  await proxy.restored();
  expect(proxy.isCut).toBe(false);
  const after = await connect(proxy.port);
  expect(await roundTrip(after, "two")).toBe("two");
  after.destroy();
});

test("a stall swallows one direction while the connection stays open, until the next cut", async () => {
  const { port } = await echo();
  const proxy = await CutProxy.start({ target: `127.0.0.1:${port}` });
  cleanups.push(() => proxy.close());
  const socket = await connect(proxy.port);
  expect(await roundTrip(socket, "one")).toBe("one");

  proxy.stall("down");
  const received: string[] = [];
  socket.on("data", (data) => received.push(data.toString()));
  socket.write("lost");
  await Bun.sleep(200);
  expect(received).toEqual([]);
  expect(proxy.swallowed).toBe(4);
  expect(socket.destroyed).toBe(false);

  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await proxy.cut(100);
  await closed;
  await proxy.restored();
  const after = await connect(proxy.port);
  expect(await roundTrip(after, "two")).toBe("two");
  after.destroy();
});
