// Run explicitly from the Desktop workspace. Uses the configured provider and synthetic login.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { LlmProviderRegistry } from "@zhujun/agentloop";
import { startDesktop } from "../src/application.ts";
import { fixtureAuth, fixturePrincipal } from "../tests/fixtures/auth.ts";
import { packageDesktopAgents } from "./package-agents.mjs";

const path = process.env.LLM_PROVIDER_CONFIG_PATH;
if (!path) throw Error("LLM_PROVIDER_CONFIG_PATH required");
const models = await LlmProviderRegistry.fromConfigFile(path);
const parent = resolve("data/verification");
await mkdir(parent, { recursive: true, mode: 0o700 });
const root = await mkdtemp(join(parent, "desktop-design-"));
await packageDesktopAgents(root);
await mkdir(join(root, "dist"));
const entry = join(root, "dist/builtin-agents.ts");
await writeFile(entry, await readFile(new URL("../src/builtin-agents.ts", import.meta.url)));
const { desktopAgentOptions } = await import(pathToFileURL(entry).href);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const inventorySha256 = sha(await readFile(join(root, "agents/design-agent/module-inventory.json")));
const app = await startDesktop({ mode: "development", dataDirectory: join(root, "data"), models,
  cloudAuth: fixtureAuth(), openBrowser: false, ...await desktopAgentOptions("packaged") });
assert.equal(app.existing, false);
try {
  const origin = app.origin;
  const login = await fetch(origin + "/api/auth/login", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: fixturePrincipal.email, password: "fixture-password-only" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await login.json();
  const get = (url, scope = true) => fetch(origin + url + (scope ? "?agentId=design-agent" : ""), { headers: { Cookie: cookie } });
  async function api(url, body) {
    const response = body === undefined ? await get(url) : await fetch(origin + url + "?agentId=design-agent", {
      method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json", "X-Desktop-CSRF": csrfToken },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const input = process.env.DESIGN_SVG_BRIEF ?? "为虚构的海洋展制作一张名为《海上来信》的竖版海报，720×1080，夕阳、帆船、海浪，几何剪纸风格。只交付一份可编辑 SVG，文字和图形分别分组。不要生成位图。";
  const start = Date.now();
  let { run } = await api("/api/runs", { requestId: randomUUID(), input, modelKey: "local:" + models.defaultModelKey });
  const url = "/api/runs/" + run.id;
  while (run.status === "running" && Date.now() - start < 450000) {
    await pause(500);
    run = (await api(url)).run;
    if (run.status === "running" && (await api(url + "/human-loop/current")).request) break;
  }
  if (run.status === "running") run = (await api(url + "/cancel", {})).run;
  const { events } = await api(url + "/events");
  const requests = events.filter(e => e.type === "model.request.completed");
  const { artifacts } = await api(url + "/artifacts");
  const final = artifacts.filter(f => f.role === "final");
  const summary = { runId: run.id, modelKey: models.defaultModelKey, inventorySha256, status: run.status,
    elapsedMs: Date.now() - start, modelRequests: requests.length,
    requestedInput: events.some(e => e.type === "run.waiting_user"),
    usage: requests.map(({ data: { usage: u } }) => [u?.inputTokens, u?.outputTokens, u?.cacheReadInputTokens]),
    tools: events.filter(e => e.type === "tool.completed").map(e => e.data.toolName),
    failures: events.filter(e => e.type.endsWith("failed")).map(e => [e.type, e.data?.code]),
    artifacts: final.map(f => ({ name: f.name, sha256: f.sha256, bytes: f.bytes, versionId: f.registration?.versionId })), root };
  await writeFile(join(root, "summary.json"), JSON.stringify(summary));
  console.log(JSON.stringify(summary));
  assert.equal(run.status, "completed");
  assert.equal(final.length, 1);
  assert.match(final[0].name, /\.svg$/i);
  const download = url + "/artifacts/" + final[0].id + "/download";
  const response = await get(download);
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, final[0].bytes);
  assert.equal(sha(bytes), final[0].sha256);
  assert.equal(sha(bytes), final[0].registration.versionId);
  assert.equal((await get(download, false)).status, 404);
  await writeFile(join(root, "delivered.svg"), bytes, { flag: "wx" });
} finally {
  await app.close();
}
