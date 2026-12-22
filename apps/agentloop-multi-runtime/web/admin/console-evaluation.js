import { escape as e, badge, dateTime, statusBadge } from './console-ui.js';
import { card, table } from './console-views.js';
const modes = [['auto_approve', '自动提交'], ['advisory', '模型审阅']];
const layouts = [['legacy', '兼容布局'], ['stable-prefix-v1', '稳定指令前缀'], ['history-prefix-v1', '长历史前缀'], ['history-prefix-v2', '长历史与工作契约前缀']];
const label = (options, value) => options.find(([key]) => key === value)?.[1] || '沿用模型配置';
export function createEvaluationController({ api, perform, notify }) {
  let config;
  const $ = id => document.getElementById(id);
  function view() { return '<div id="evaluation-content" aria-live="polite">正在加载运行设置…</div>'; }
  function draw() {
    const nodes = config.runtimeNodes || [];
    const current = node => node.runSettings && config.saved && node.runSettings.revision === config.revision
      && node.runSettings.assessmentMode === config.assessmentMode && node.runSettings.promptLayout === config.promptLayout;
    const pending = nodes.filter(node => node.runSettings && config.saved && !current(node)).length;
    $('evaluation-content').innerHTML = `${card('运行设置', '统一应用于所有模型；Runtime Host 重启后用于新任务', `
      <form id="evaluation-form" class="evaluation-form">
        <section><h3>答案评估</h3><label for="assessment-mode">评估方式</label>
          <select id="assessment-mode" name="assessmentMode">${modes.map(([value,text]) => `<option value="${value}" ${value === config.assessmentMode ? 'selected' : ''}>${text}</option>`).join('')}</select>
          <p class="note">自动提交跳过模型审阅。模型审阅通常一次，最多两次，由执行阶段核实建议并定稿。两种模式均检查必要的来源、权限与交付条件。</p></section>
        <section><h3>前缀缓存</h3><label for="runtime-prompt-layout">前缀缓存布局</label>
          <select id="runtime-prompt-layout" name="promptLayout">${layouts.map(([value,text]) => `<option value="${value}" ${value === config.promptLayout ? 'selected' : ''}>${text}</option>`).join('')}</select>
          <p class="note">统一作用于所有模型。稳定指令前缀复用固定规则与 Skill；长历史前缀进一步为保留的工具历史提供前缀复用条件。实际命中取决于模型服务。</p></section>
        <div class="evaluation-saved">${config.saved ? `${badge('已保存 v' + config.revision, 'blue')}<span>${e(label(modes, config.assessmentMode))} · ${e(label(layouts, config.promptLayout))}</span><small>更新于 ${dateTime(config.updatedAt)}</small>` : badge('尚未保存，实例沿用部署配置', 'amber')}</div>
        <p class="muted">保存后需由部署管理员重启 Runtime Host。已有任务保留原评估方式；不会自动重启或中断任务。下表为实例最近一次有效心跳上报。</p>
        <p id="evaluation-error" class="dialog-error" role="alert"></p>
        <div class="evaluation-actions"><button id="save-evaluation" type="submit" class="primary">保存运行设置</button><span id="evaluation-status">${pending ? `${pending} 个实例待重启应用` : '查看下方实例生效状态'}</span></div>
      </form>`)}
      ${card('实例生效状态', '未上报或离线的实例不视为已生效', table(['Runtime 实例', '状态', '答案评估', '前缀布局', '配置状态'], nodes.length ? nodes.map(node => {
        const active = node.runSettings;
        return `<tr><td>${e(node.id)}</td><td>${statusBadge(node.status)}</td><td>${active ? e(label(modes, active.assessmentMode)) : '未上报'}</td><td>${active ? e(label(layouts, active.promptLayout)) : '未上报'}</td><td>${!active ? badge('未确认', 'amber') : current(node) ? badge('已生效 v' + active.revision, 'green') : !config.saved ? badge('部署配置', 'blue') : badge('待重启应用', 'amber')}</td></tr>`;
      }).join('') : '<tr><td colspan="5">尚无已注册实例</td></tr>'))}`;
    $('evaluation-form').onsubmit = event => { event.preventDefault(); void perform(async () => {
      const result = await api('/run-settings', { expectedRevision: config.revision,
        assessmentMode: $('assessment-mode').value, promptLayout: $('runtime-prompt-layout').value });
      config = result; draw(); notify('运行设置已保存，Runtime Host 重启后生效');
    }, event.submitter, 'evaluation-error'); };
  }
  async function load() { config = await api('/run-settings'); draw(); }
  return { view, load };
}
