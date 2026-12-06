import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import { RuntimeRedisClient } from "../src/storage/runtime-redis-client.ts";

async function endpoint(t: test.TestContext, handle: (args: string[], socket: Socket, connection: number) => void) {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer(socket => {
    const connection = ++connections;
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", data => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        const header = buffer.indexOf("\r\n");
        if (header < 0) return;
        const count = Number(buffer.toString("utf8", 1, header)), args: string[] = [];
        let cursor = header + 2;
        for (let i = 0; i < count; i++) {
          const end = buffer.indexOf("\r\n", cursor);
          if (end < 0) return;
          const length = Number(buffer.toString("utf8", cursor + 1, end));
          if (buffer.length < end + 2 + length + 2) return;
          args.push(buffer.toString("utf8", end + 2, end + 2 + length)); cursor = end + 2 + length + 2;
        }
        buffer = buffer.subarray(cursor); handle(args, socket, connection);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `redis://127.0.0.1:${(server.address() as { port: number }).port}`, connections: () => connections };
}

test("a command timeout rejects the whole old pipeline, then new commands reconnect without replay", async t => {
  const commands: string[][] = [];
  const server = await endpoint(t, (args, socket, connection) => {
    commands.push(args);
    if (connection === 1 && args[0] === "INCR") socket.write("$6\r\npar");
    if (connection > 1) socket.write("+PONG\r\n");
  });
  const client = new RuntimeRedisClient(server.url, 100); t.after(() => client.close());
  const results = await Promise.allSettled([client.sendCommand(["INCR", "counter"]), client.sendCommand(["GET", "counter"])]);
  assert.ok(results.every(result => result.status === "rejected" && /command timed out/.test(String(result.reason))));
  assert.deepEqual(await Promise.all([client.sendCommand(["PING"]), client.sendCommand(["PING"])]), ["PONG", "PONG"]);
  assert.equal(server.connections(), 2);
  assert.deepEqual(commands, [["INCR", "counter"], ["GET", "counter"], ["PING"], ["PING"]]);
});

test("every replacement connection authenticates and selects its database before concurrent application commands", async t => {
  const commands: { connection: number; args: string[] }[] = [];
  const server = await endpoint(t, (args, socket, connection) => {
    commands.push({ connection, args });
    if (args[0] === "AUTH" || args[0] === "SELECT") socket.write("+OK\r\n");
    else if (connection === 1) socket.destroy();
    else socket.write("+PONG\r\n");
  });
  const client = new RuntimeRedisClient(server.url.replace("redis://", "redis://user:secret@") + "/2", 500); t.after(() => client.close());
  await assert.rejects(client.sendCommand(["PING"]), /connection closed/);
  assert.deepEqual(await Promise.all([client.sendCommand(["PING"]), client.sendCommand(["PING"])]), ["PONG", "PONG"]);
  for (const connection of [1, 2]) assert.deepEqual(commands.filter(command => command.connection === connection).slice(0, 3).map(command => command.args), [["AUTH", "user", "secret"], ["SELECT", "2"], ["PING"]]);
  assert.equal(server.connections(), 2);
});

test("failed authentication discards the connection, while ordinary Redis errors keep a healthy connection", async t => {
  const commands: string[] = [];
  const server = await endpoint(t, (args, socket, connection) => {
    commands.push(args[0]);
    if (args[0] === "AUTH") socket.write(connection === 1 ? "-WRONGPASS invalid credentials\r\n" : "+OK\r\n");
    else socket.write(args[0] === "BAD" ? "-ERR unknown command\r\n" : "+PONG\r\n");
  });
  const client = new RuntimeRedisClient(server.url.replace("redis://", "redis://:secret@"), 500); t.after(() => client.close());
  await assert.rejects(client.sendCommand(["PING"]), /WRONGPASS/);
  assert.equal(await client.sendCommand(["PING"]), "PONG");
  await assert.rejects(client.sendCommand(["BAD"]), /ERR unknown command/);
  assert.equal(await client.sendCommand(["PING"]), "PONG");
  assert.equal(server.connections(), 2);
  assert.deepEqual(commands, ["AUTH", "AUTH", "PING", "BAD", "PING"]);
});

test("close during connection initialization rejects waiters and permanently disables reconnect", async t => {
  let authenticate!: () => void;
  const authenticating = new Promise<void>(resolve => { authenticate = resolve; });
  const server = await endpoint(t, () => authenticate());
  const client = new RuntimeRedisClient(server.url.replace("redis://", "redis://:secret@"), 500);
  const pending = Promise.allSettled([client.sendCommand(["PING"]), client.sendCommand(["PING"])]);
  await authenticating; await client.close();
  assert.ok((await pending).every(result => result.status === "rejected" && /closed/.test(String(result.reason))));
  await assert.rejects(client.sendCommand(["PING"]), /closed/);
  assert.equal(server.connections(), 1);
});
