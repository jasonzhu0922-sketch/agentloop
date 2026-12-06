import { escape as e, empty } from "./console-ui.js";

export function userAgentAccess(snapshot) { return snapshot.userAgentAccess ?? snapshot.grants ?? []; }
export function enabledAgentIds(snapshot, user) {
  return userAgentAccess(snapshot).filter(access => access.tenantId === user.tenantId && access.userId === user.userId && access.enabled).map(access => access.agentId);
}
export function agentPickerMarkup(snapshot, selectedIds = []) {
  const selected = new Set(selectedIds);
  if (!snapshot.agents.length) return empty("尚未注册 Agent", "在 Agent 管理中完成注册后，即可为用户授权。", "agent");
  return `<fieldset class="skill-picker agent-picker"><legend>可使用的 Agent</legend>${snapshot.agents.map(agent => {
    const active = snapshot.active.find(value => value.agentId === agent.agentId);
    const state = !active ? "尚未发布" : active.enabled ? "已启用" : "已停用";
    return `<label class="skill-choice"><input type="checkbox" data-user-agent="${e(agent.agentId)}" ${selected.has(agent.agentId) ? "checked" : ""}><span><strong>${e(agent.displayName)}</strong>${agent.description ? `<small>${e(agent.description)}</small>` : ""}<small>${state}</small></span></label>`;
  }).join("")}</fieldset>`;
}
export function selectedAgentIds(root) { return [...root.querySelectorAll("[data-user-agent]:checked")].map(input => input.dataset.userAgent); }
