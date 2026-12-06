export const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const paths = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M15 3.13a4 4 0 0 1 0 7.75"/><circle cx="9" cy="7" r="4"/>',
  agent: '<rect x="4" y="6" width="16" height="14" rx="4"/><path d="M12 2v4M8 12h.01M16 12h.01M8 16h8M1 11v4m22-4v4"/>',
  box: '<path d="m21 8-9 5-9-5m9 5v9M3 7l9-5 9 5v10l-9 5-9-5Z"/>',
  server: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01M11 6.5h6m-6 11h6"/>',
  shield: '<path d="M12 22s9-4 9-11V4l-9-3-9 3v7c0 7 9 11 9 11Z"/><path d="m8 11 3 3 5-5"/>',
  audit: '<path d="M9 3H5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2h-4"/><rect x="9" y="1" width="6" height="4" rx="1"/><path d="M7 10h10M7 14h10M7 18h6"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  refresh: '<path d="M20 7A9 9 0 1 0 21 14M20 2v5h-5"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  warning: '<path d="m12 3 10 18H2Z"/><path d="M12 9v4m0 4h.01"/>',
  logout: '<path d="M9 21H4V3h5m6 5 4 4-4 4m-7-4h11"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
export const icon = (name, className = "") => `<svg class="icon ${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.grid}</svg>`;
export const badge = (text, tone = "neutral") => `<span class="badge ${tone}"><span class="badge-dot"></span>${escape(text)}</span>`;
export const statusBadge = status => ({ ready: badge("就绪", "green"), draining: badge("排空中", "amber"), offline: badge("离线", "neutral") })[status] || badge("未知");
export const dateTime = value => value ? new Date(Number(value)).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
export function empty(title, description, glyph = "box", action = "") { return `<div class="empty-state">${icon(glyph)}<h3>${escape(title)}</h3><p>${escape(description)}</p>${action}</div>`; }
export const mono = value => `<span class="mono">${escape(value || "—")}</span>`;
export const actionNames = { "user.agents.update": "更新用户 Agent 授权", "agent.settings.update": "更新 Agent 配置", "runtime.settings.update": "更新运行设置", "release.activate": "激活 Release", "agent.disable": "禁用 Agent", "grant.update": "更新访问授权", "runtime.state": "更新实例状态", "runtime.state.update": "更新实例状态", "user.create": "创建账号", "user.profile.update": "修改用户资料", "user.disable": "停用账号", "user.enable": "恢复账号", "user.sessions.revoke": "撤销全部会话", "user.password.reset": "重置密码" };
export const actionName = action => actionNames[action] || action;
export function normalizeAudit(snapshot, accountAudit = []) {
  return [...snapshot.audit.map((row, index) => ({ id: row.id || `${row.at}:${row.action}:${row.actor}:${index}`, at: row.at, action: row.action, actor: row.actor, target: row.agentId || row.detail?.runtimeId || "平台", detail: row.detail, source: "平台控制" })),
    ...accountAudit.map(row => ({ id: row.id, at: Number(row.created_at), action: row.action, actor: `${row.actor_tenant_id}/${row.actor_user_id}`, target: row.target_user_id, source: "统一账号", detail: null }))].sort((a, b) => b.at - a.at);
}
export function effectiveRuntimes(snapshot) {
  return snapshot.runtimeNodes.map(node => ({ ...node, deployment: snapshot.deployments.find(deployment => deployment.runtimeId === node.id) }));
}
