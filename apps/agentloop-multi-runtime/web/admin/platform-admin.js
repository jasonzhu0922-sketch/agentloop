import { createRouterClient } from "../shared/api/router-client.js";
const $ = id => document.getElementById(id);
const api = globalThis.AGENTLOOP_ROUTER_URL || "/api";
const token = () => sessionStorage.getItem("agentloop.multi-runtime.auth-token.v1");
const client = createRouterClient({ baseUrl: api, tokenProvider: token });
let snapshot;
async function call(path, body) {
  const response = await client.request(`/v1/platform/admin${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token() || ""}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`); return result;
}
function options(id, rows, label) {
  const select = $(id); select.replaceChildren();
  for (const row of rows) { const option = document.createElement("option"); option.value = label(row).value; option.textContent = label(row).text; select.append(option); }
}
function table(id, headings, rows) {
  const target = $(id); target.replaceChildren(); const table = document.createElement("table"); const head = table.createTHead().insertRow();
  for (const heading of headings) { const cell = document.createElement("th"); cell.textContent = heading; head.append(cell); }
  const body = table.createTBody(); for (const values of rows) { const row = body.insertRow(); for (const value of values) row.insertCell().textContent = String(value ?? ""); } target.append(table);
}
function releases() { options("release", snapshot.releases.filter(r => r.agentId === $("agent").value), r => ({ value: r.releaseId, text: r.releaseId })); }
async function refresh() {
  snapshot = await call("");
  table("agents", ["Agent", "名称", "Release", "启用"], snapshot.agents.map(a => { const active = snapshot.active.find(r => r.agentId === a.agentId); return [a.agentId, a.displayName, active?.releaseId, active?.enabled]; }));
  table("runtimes", ["Runtime", "Agent", "Release", "存储域", "调度状态"], snapshot.deployments.map(d => [d.runtimeId, d.agentId, d.releaseId, d.storageDomainId, snapshot.runtimeStates.find(r => r.runtimeId === d.runtimeId)?.status || "心跳决定"]));
  for (const id of ["agent", "grant-agent"]) options(id, snapshot.agents, a => ({ value: a.agentId, text: a.displayName }));
  options("runtime", snapshot.deployments, d => ({ value: d.runtimeId, text: d.runtimeId })); releases();
  $("audit").textContent = JSON.stringify(snapshot.audit, null, 2);
}
async function mutate(path, body) { try { await call(path, body); await refresh(); $("status").textContent = "操作已保存并记录审计。"; } catch (error) { $("status").textContent = error.message; } }
$("agent").addEventListener("change", releases);
$("activate").addEventListener("submit", event => { event.preventDefault(); void mutate("/activate", { agentId: $("agent").value, releaseId: $("release").value }); });
$("disable").addEventListener("click", () => void mutate("/disable", { agentId: $("agent").value }));
$("runtime-state").addEventListener("submit", event => { event.preventDefault(); void mutate("/runtime-state", { runtimeId: $("runtime").value, status: $("state").value }); });
$("grant").addEventListener("submit", event => { event.preventDefault(); void mutate("/grant", { tenantId: $("tenant").value, userId: $("user").value, agentId: $("grant-agent").value, storageDomainId: $("domain").value, enabled: $("enabled").checked, skillNames: $("skills").value.split(",").map(s => s.trim()).filter(Boolean) }); });
void refresh().catch(error => { $("status").textContent = error.message; });
