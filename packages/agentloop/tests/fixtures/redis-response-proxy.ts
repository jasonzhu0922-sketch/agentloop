import { connect, createServer, type Socket } from "node:net";

/** Forward commands to a real Redis but lose a selected socket's responses. */
export async function redisResponseProxy(targetUrl: string) {
  const target = new URL(targetUrl), sockets = new Set<Socket>();
  let dropNext = false, connections = 0, dropped = 0;
  const server = createServer(downstream => {
    connections++;
    const upstream = connect({ host: target.hostname, port: Number(target.port) });
    sockets.add(downstream); sockets.add(upstream);
    let dropping = false;
    downstream.pipe(upstream);
    upstream.on("data", data => {
      if (dropNext) { dropNext = false; dropping = true; }
      if (dropping) dropped++; else downstream.write(data);
    });
    for (const [socket, peer] of [[downstream, upstream], [upstream, downstream]]) {
      socket.on("error", () => peer.destroy());
      socket.on("close", () => { sockets.delete(socket); peer.destroy(); });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `redis://127.0.0.1:${(server.address() as { port: number }).port}`,
    dropNextReply() { dropNext = true; },
    connections: () => connections,
    dropped: () => dropped,
    async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
