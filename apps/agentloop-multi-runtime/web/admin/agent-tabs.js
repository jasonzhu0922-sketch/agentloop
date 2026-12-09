/** Each panel retains its form state while switching; tab changes never submit a form. */
export function agentTabsMarkup(panels) {
  return `<div class="agent-tabs" role="tablist" aria-label="Agent 详情">${panels.map(([key, label], index) => `<button type="button" class="tab${index ? '' : ' active'}" id="agent-tab-${key}" role="tab" aria-selected="${!index}" aria-controls="agent-panel-${key}" tabindex="${index ? -1 : 0}" data-agent-tab="${key}">${label}</button>`).join('')}</div><div class="agent-tab-content">${panels.map(([key, , content], index) => `<section role="tabpanel" id="agent-panel-${key}" aria-labelledby="agent-tab-${key}" data-agent-panel="${key}" ${index ? 'hidden' : ''}>${content}</section>`).join('')}</div>`;
}
export function bindAgentTabs(root, initial = 'overview') {
  const tabs = [...root.querySelectorAll('[data-agent-tab]')];
  const select = key => {
    if (!tabs.some(tab => tab.dataset.agentTab === key)) key = tabs[0]?.dataset.agentTab;
    root.dataset.activeTab = key;
    for (const tab of tabs) { const active = tab.dataset.agentTab === key; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; }
    for (const panel of root.querySelectorAll('[data-agent-panel]')) panel.hidden = panel.dataset.agentPanel !== key;
  };
  tabs.forEach((tab, index) => {
    tab.onclick = () => select(tab.dataset.agentTab);
    tab.onkeydown = event => {
      const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined;
      if (next === undefined) return;
      event.preventDefault(); select(tabs[next].dataset.agentTab); tabs[next].focus();
    };
  });
  select(initial);
}
