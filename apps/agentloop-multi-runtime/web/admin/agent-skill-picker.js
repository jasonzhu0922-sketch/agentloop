import { escape as e } from "./console-ui.js";

export function authorizationOptions(snapshot, agentId) {
  return snapshot.authorizationOptions?.find(options => options.agentId === agentId) ?? { agentId, configurationIssue: "authorization_metadata_unavailable" };
}
export function skillPickerMarkup(options, names = []) {
  const selected = new Set(names), skills = options.skills ?? [], available = new Set(skills.map(skill => skill.name));
  const row = (name, title, description, current = true) => `<label class="skill-choice"><input type="checkbox" data-skill-name="${e(name)}" ${current ? "data-current-skill" : ""} ${selected.has(name) ? "checked" : ""}><span><strong>${e(title)}</strong><small>${e(description)}</small></span></label>`;
  const legacy = names.filter(name => name !== "*" && !available.has(name));
  return `<fieldset class="skill-picker"><legend>Skill 范围</legend><p class="muted small">选择此 Agent 对已授权用户开放的能力；不勾选则不提供业务 Skill。</p>
    ${options.skills === undefined ? '<p class="skill-picker-note">此 Agent 尚未完成初始化，Skill 清单会在初始化后自动显示。</p>' : skills.length ? '<div class="skill-picker-actions"><button type="button" data-select-skills="all">全选当前清单</button><button type="button" data-select-skills="none">清空选择</button></div>' : '<p class="skill-picker-note">此 Agent 当前没有可授权的 Skill。</p>'}
    ${skills.map(skill => row(skill.name, skill.displayName || skill.name, skill.description)).join("")}
    ${legacy.map(name => row(name, name, "现有授权：当前清单未提供此 Skill，可取消授权。", false)).join("")}
    ${options.skills !== undefined || selected.has("*") ? `<label class="skill-choice skill-choice-all"><input type="checkbox" data-all-skills ${selected.has("*") ? "checked" : ""}><span><strong>允许全部 Skill（包含后续新增）</strong><small>开启后无需逐项勾选；新增 Skill 也会自动授权。</small></span></label>` : ""}
  </fieldset>`;
}
export function bindSkillPicker(root) {
  const all = root.querySelector("[data-all-skills]"), rows = [...root.querySelectorAll("[data-skill-name]")];
  const sync = () => { for (const row of rows) row.disabled = !!all?.checked; };
  all?.addEventListener("change", sync); sync();
  root.querySelectorAll("[data-select-skills]").forEach(button => button.addEventListener("click", () => {
    if (all) all.checked = false;
    for (const row of rows) row.checked = button.dataset.selectSkills === "all" && row.hasAttribute("data-current-skill");
    sync();
  }));
}
export function selectedSkills(root) {
  if (root.querySelector("[data-all-skills]")?.checked) return ["*"];
  return [...root.querySelectorAll("[data-skill-name]:checked")].map(input => input.dataset.skillName);
}
