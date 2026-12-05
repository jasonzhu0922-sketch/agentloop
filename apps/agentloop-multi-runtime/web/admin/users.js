import { createRouterClient } from "../shared/api/router-client.js";

const $ = id => document.getElementById(id);
const client = createRouterClient({ baseUrl: globalThis.AGENTLOOP_ROUTER_URL || "/api", tokenProvider: () => sessionStorage.getItem("agentloop.multi-runtime.auth-token.v1") });
let snapshot, selected, offset = 0;
const pageSize = 30;
async function api(path, body) {
  const response = await client.request(`/v1/platform/admin${path}`, { method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  if (response.status === 401) { location.replace("/login?next=/admin/users"); throw Error("请重新登录。"); }
  const result = await response.json();
  if (!response.ok) throw Error(messages[result.error] || result.error || `HTTP ${response.status}`);
  return result;
}
const messages = { platform_admin_required: "需要平台管理员权限。", account_administration_unavailable: "账号管理尚未配置或暂不可用。", protected_administrator: "不能停用已配置的平台管理员。", email_registered: "此邮箱已注册。", invalid_display_name: "姓名须为 2 至 40 个字符。", invalid_password: "密码须为 12 至 256 个字符。" };
async function run(action) {
  $("status").textContent = "处理中…";
  try { await action(); $("status").textContent = "操作完成。"; }
  catch (error) { $("status").textContent = error.message; }
}
function button(label, handler) { const element = document.createElement("button"); element.type = "button"; element.textContent = label; element.onclick = () => void run(handler); return element; }
function cell(row, value) { const td = row.insertCell(); td.textContent = value; return td; }
async function loadUsers() {
  const data = await api(`/users?query=${encodeURIComponent($("query").value)}&limit=${pageSize}&offset=${offset}`);
  $("users").replaceChildren();
  for (const user of data.users) {
    const row = document.createElement("tr"); row.dataset.userId = user.userId;
    cell(row, `${user.displayName || "未填写姓名"}\n${user.email}`);
    const identity = cell(row, ""); for (const value of [user.tenantId, user.userId]) { const small = document.createElement("small"); small.textContent = value; identity.append(small); }
    cell(row, user.enabled ? "正常" : "已停用"); cell(row, String(user.activeSessionCount));
    const actions = cell(row, "");
    actions.append(button("资料与授权", async () => selectUser(user)), button(user.enabled ? "停用账号" : "恢复账号", async () => {
      if (user.enabled && !confirm(`停用 ${user.email} 并撤销其全部登录会话？`)) return;
      await api(`/users/${encodeURIComponent(user.userId)}`, { enabled: !user.enabled }); await refresh();
    }), button("退出全部会话", async () => {
      if (!confirm(`退出 ${user.email} 的全部登录会话？`)) return;
      await api(`/users/${encodeURIComponent(user.userId)}/revoke-sessions`, {}); await refresh();
    }));
    $("users").append(row);
  }
  $("previous").disabled = offset === 0; $("next").disabled = !data.hasMore;
}
function fillSelect(id, rows) { $(id).replaceChildren(); for (const row of rows) { const option = document.createElement("option"); option.value = row.value; option.textContent = row.label; $(id).append(option); } }
function domains() {
  const agentId = $("grant-agent").value;
  fillSelect("grant-domain", [...new Set(snapshot.deployments.filter(d => d.agentId === agentId).map(d => d.storageDomainId))].map(value => ({ value, label: value })));
  const current = selected && snapshot.grants.find(g => g.agentId === agentId && g.userId === selected.userId && g.tenantId === selected.tenantId);
  if (current) $("grant-domain").value = current.storageDomainId;
  $("grant-skills").value = current?.skillNames?.join(", ") || "";
  $("grant-enabled").checked = current?.enabled ?? true;
}
function selectUser(user) {
  selected = user; $("selected-user").textContent = `${user.email} · ${user.tenantId} / ${user.userId}`;
  $("save-password").disabled = false;
  $("display-name").value = user.displayName; $("save-profile").disabled = false; $("save-grant").disabled = false;
  const grants = snapshot.grants.filter(g => g.userId === user.userId && g.tenantId === user.tenantId);
  $("grants").textContent = grants.length ? grants.map(g => `${g.agentId} · ${g.storageDomainId} · ${g.enabled ? "允许" : "已撤销"} · Skill: ${(g.skillNames || []).join(", ") || "无"}`).join("\n") : "尚无 Agent 授权。";
  domains();
}
async function refresh() {
  snapshot = await api("");
  const previousAgent = $("grant-agent").value;
  fillSelect("grant-agent", snapshot.agents.map(a => ({ value: a.agentId, label: a.displayName })));
  if (snapshot.agents.some(a => a.agentId === previousAgent)) $("grant-agent").value = previousAgent;
  domains(); await loadUsers();
  if (selected) selectUser(selected);
  const { audit } = await api("/users/audit"); $("audit").replaceChildren();
  for (const item of audit) { const row = document.createElement("tr"); for (const value of [new Date(Number(item.created_at)).toLocaleString(), item.action, `${item.actor_tenant_id}/${item.actor_user_id}`, item.target_user_id]) cell(row, value); $("audit").append(row); }
}
$("search-form").onsubmit = event => { event.preventDefault(); offset = 0; void run(loadUsers); };
$("previous").onclick = () => { offset = Math.max(0, offset - pageSize); void run(loadUsers); };
$("next").onclick = () => { offset += pageSize; void run(loadUsers); };
$("grant-agent").onchange = domains;
$("create-user").onsubmit = event => { event.preventDefault(); void run(async () => {
  const password = $("create-password").value; $("create-password").value = "";
  await api("/users", { email: $("create-email").value, password, ...($("create-name").value.trim() ? { displayName: $("create-name").value.trim() } : {}) });
  $("create-user").reset(); offset = 0; await refresh();
}); };
$("profile").onsubmit = event => { event.preventDefault(); if (!selected) return; void run(async () => {
  await api(`/users/${encodeURIComponent(selected.userId)}`, { displayName: $("display-name").value }); selected = { ...selected, displayName: $("display-name").value }; await refresh();
}); };
$("reset-password").onsubmit = event => { event.preventDefault(); if (!selected) return;
  if (!confirm(`重置 ${selected.email} 的密码并撤销全部登录会话？`)) return;
  const password = $("new-password").value; $("new-password").value = "";
  void run(async () => { await api(`/users/${encodeURIComponent(selected.userId)}/reset-password`, { password }); await refresh(); });
};
$("grant-user").onsubmit = event => { event.preventDefault(); if (!selected) return; void run(async () => {
  await api("/grant", { userId: selected.userId, tenantId: selected.tenantId, agentId: $("grant-agent").value, storageDomainId: $("grant-domain").value,
    skillNames: $("grant-skills").value.split(",").map(s => s.trim()).filter(Boolean), enabled: $("grant-enabled").checked }); await refresh();
}); };
void run(refresh);
