import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AccountServiceClient } from "@zhujun/agentloop-identity";

test("native Node entry starts with presence enabled and preserves account sessions across restart", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "account-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1"); await once(reservation, "listening");
  const address = reservation.address(); assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${address.port}`;
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("ACCOUNT_") || key === "PLATFORM_ADMIN_SUBJECTS") delete env[key];
  Object.assign(env, { ACCOUNT_SERVICE_HOST: "127.0.0.1", ACCOUNT_SERVICE_PORT: String(address.port),
    ACCOUNT_SERVICE_DATABASE_DRIVER: "sqlite", ACCOUNT_SERVICE_DATABASE_PATH: join(root, "accounts.db") });
  async function start() {
    // Use the production entry and native Node syntax stripping, without a TS transpiler or a developer .env.
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url))], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close"); child.kill("SIGTERM"); await closed;
    };
    t.after(stop);
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error(`account startup timed out: ${output}`)), 8_000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`account exited (${code}): ${output}`)); });
      child.stderr.on("data", chunk => { output += chunk; });
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("AgentLoop Account Service listening")) { clearTimeout(timer); resolve(); }
      });
    });
    assert.equal((await fetch(`${origin}/healthz`)).status, 200);
    return stop;
  }
  const stop = await start();
  const desktop = new AccountServiceClient(origin);
  const credentials = { email: "startup@example.test", password: "startup-fixture-password-12" };
  const session = await desktop.authenticate("register", credentials.email, credentials.password);
  for (const clientType of ["web", "desktop"]) {
    const response = await fetch(`${origin}/v1/auth/presence`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ clientId: `startup_client_${clientType}`, clientType, online: true }) });
    assert.equal(response.status, 204);
  }
  await stop();
  await start();
  assert.deepEqual(await desktop.current(session.token), session.principal);
  assert.deepEqual((await desktop.authenticate("login", credentials.email, credentials.password)).principal, session.principal);
  await desktop.logout(session.token);
  await assert.rejects(desktop.current(session.token), /session_invalid/);
});
