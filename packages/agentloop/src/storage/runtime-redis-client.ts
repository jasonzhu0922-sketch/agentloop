import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { RuntimeRedisPort } from "./redis-runtime-state-store.ts";

class RedisCommandError extends Error {}
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Connection = {
  socket: Socket;
  ready: Promise<void>;
  pending: Pending[];
  buffer: Buffer;
  error?: Error;
  cancelConnect?: (error: Error) => void;
};
/** Small RESP2 transport; host applications can alternatively supply their own Redis port. */
export class RuntimeRedisClient implements RuntimeRedisPort {
  private connection?: Connection;
  private closed = false;
  private readonly target: URL;
  private readonly timeoutMs: number;
  constructor(url: string, timeoutMs = 5000) {
    this.timeoutMs = timeoutMs;
    this.target = new URL(url);
    if (!["redis:", "rediss:"].includes(this.target.protocol) || !this.target.hostname) throw new TypeError("Invalid Runtime Redis URL");
    if (!/^\/\d*$/.test(this.target.pathname || "/")) throw new TypeError("Invalid Redis database number");
  }
  private async open(): Promise<Connection> {
    if (this.closed) throw new Error("Runtime Redis client is closed");
    let connection = this.connection;
    if (!connection) {
      const options = { host: this.target.hostname, port: Number(this.target.port || 6379) };
      const socket = this.target.protocol === "rediss:" ? connectTls({ ...options, servername: this.target.hostname }) : connectTcp(options);
      connection = { socket, ready: Promise.resolve(), pending: [], buffer: Buffer.alloc(0) };
      this.connection = connection;
      connection.ready = this.initialize(connection).catch(error => { this.fail(connection!, error); throw error; });
    }
    await connection.ready;
    return connection;
  }
  private async initialize(connection: Connection): Promise<void> {
    const { socket } = connection;
    socket.setNoDelay(true);
    socket.on("data", data => {
      if (connection.error) return;
      connection.buffer = Buffer.concat([connection.buffer, typeof data === "string" ? Buffer.from(data) : data]);
      try {
        for (;;) {
          const result = parse(connection.buffer, 0);
          if (!result) break;
          connection.buffer = connection.buffer.subarray(result.end);
          const pending = connection.pending.shift();
          if (!pending) throw new Error("Unexpected Redis response");
          if (result.value instanceof RedisCommandError) pending.reject(result.value); else pending.resolve(result.value);
        }
      } catch (error) { this.fail(connection, error as Error); }
    });
    socket.on("error", error => this.fail(connection, error));
    socket.on("close", () => this.fail(connection, new Error("Runtime Redis connection closed")));
    await new Promise<void>((resolve, reject) => {
      const ready = this.target.protocol === "rediss:" ? "secureConnect" : "connect";
      const cleanup = () => { clearTimeout(timer); socket.off(ready, done); connection.cancelConnect = undefined; };
      const done = () => { cleanup(); resolve(); };
      const timer = setTimeout(() => this.fail(connection, new Error("Runtime Redis connection timed out")), this.timeoutMs);
      connection.cancelConnect = error => { cleanup(); reject(error); };
      socket.once(ready, done);
    });
    if (this.target.password) await this.command(connection, ["AUTH", ...(this.target.username ? [decodeURIComponent(this.target.username)] : []), decodeURIComponent(this.target.password)]);
    const db = Number(this.target.pathname.slice(1) || 0);
    if (db) await this.command(connection, ["SELECT", String(db)]);
  }
  private fail(connection: Connection, error: Error) {
    if (connection.error) return;
    connection.error = error;
    // Retire only this socket generation. Its late close/data events cannot
    // poison a replacement connection or settle that connection's commands.
    if (this.connection === connection) this.connection = undefined;
    connection.cancelConnect?.(error);
    for (const pending of connection.pending.splice(0)) pending.reject(error);
    connection.buffer = Buffer.alloc(0);
    connection.socket.destroy();
  }
  private async command(connection: Connection, args: string[]): Promise<unknown> {
    if (this.closed) throw new Error("Runtime Redis client is closed");
    if (connection.error) throw connection.error;
    if (connection.pending.length >= 1000) throw new Error("Runtime Redis command queue is full");
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(connection, new Error("Runtime Redis command timed out; receipt reconciliation required")), this.timeoutMs);
      connection.pending.push({ resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      const chunks = [Buffer.from(`*${args.length}\r\n`)];
      for (const arg of args) { const data = Buffer.from(arg); chunks.push(Buffer.from(`$${data.length}\r\n`), data, Buffer.from("\r\n")); }
      try { connection.socket.write(Buffer.concat(chunks)); }
      catch (error) { this.fail(connection, error as Error); }
    });
  }
  // Never replay a failed command: writes may already have committed. Callers
  // can use a new connection for receipt reconciliation or a later read.
  async sendCommand(args: string[]) { return await this.command(await this.open(), args); }
  async close() { this.closed = true; if (this.connection) this.fail(this.connection, new Error("Runtime Redis client closed")); }
}

function parse(buffer: Buffer, offset: number): { value: unknown; end: number } | undefined {
  if (offset >= buffer.length) return;
  const newline = buffer.indexOf("\r\n", offset);
  if (newline < 0) return;
  const type = String.fromCharCode(buffer[offset]), text = buffer.toString("utf8", offset + 1, newline), end = newline + 2;
  if (type === "+") return { value: text, end };
  if (type === "-") return { value: new RedisCommandError(text), end };
  if (type === ":") return { value: Number(text), end };
  const length = Number(text);
  if (!Number.isSafeInteger(length) || length < -1) throw new Error("Invalid Redis response length");
  if (type === "$") {
    if (length === -1) return { value: null, end };
    if (buffer.length < end + length + 2) return;
    if (buffer.toString("ascii", end + length, end + length + 2) !== "\r\n") throw new Error("Invalid Redis bulk response");
    return { value: buffer.toString("utf8", end, end + length), end: end + length + 2 };
  }
  if (type === "*") {
    if (length === -1) return { value: null, end };
    const values: unknown[] = []; let cursor = end;
    for (let i = 0; i < length; i++) { const item = parse(buffer, cursor); if (!item) return; values.push(item.value); cursor = item.end; }
    return { value: values, end: cursor };
  }
  throw new Error("Unsupported Redis response type");
}
