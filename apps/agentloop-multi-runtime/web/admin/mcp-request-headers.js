import { escape as e } from './console-ui.js';

export const requestHeadersFields = '<fieldset class="integration-probe-section"><legend>附加请求头</legend><p class="muted small">静态值直接发送；用户属性在调用时读取当前用户的资料。认证请使用下方认证配置。</p><div id="mcp-request-headers"></div><button type="button" id="add-mcp-request-header">添加请求头</button><small>动态值缺失时会停止调用并提示补全资料。连接测试仅验证握手与工具发现，不使用用户属性。</small></fieldset>';

export function bindRequestHeaders(root, bindings = []) {
  const container = root.querySelector('#mcp-request-headers');
  function add(binding = { name: '', source: 'static', value: '' }) {
    const row = document.createElement('div'); row.dataset.headerBinding = ''; row.className = 'form-section';
    row.innerHTML = `<label>请求头名称<input data-header-name required maxlength="100" value="${e(binding.name)}" placeholder="X-XAgent-Employee-No"></label><label>值来源<select data-header-source><option value="static" ${binding.source === 'static' ? 'selected' : ''}>直接填写（静态）</option><option value="userAttribute" ${binding.source === 'userAttribute' ? 'selected' : ''}>用户属性（动态）</option></select></label><label data-static-field>固定值<input data-header-value maxlength="4096" value="${e(binding.value || '')}" placeholder="填写固定值"></label><label data-attribute-field>用户属性<select data-header-attribute>${[['userNumber', '用户编号（管理员维护）'], ['userId', '用户 ID'], ['email', '登录邮箱']].map(([value, label]) => `<option value="${value}" ${binding.attribute === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label><button type="button" data-remove-header class="link-button text-danger">移除请求头</button>`;
    const sync = () => {
      const dynamic = row.querySelector('[data-header-source]').value === 'userAttribute';
      row.querySelector('[data-static-field]').hidden = dynamic;
      row.querySelector('[data-attribute-field]').hidden = !dynamic;
      row.querySelector('[data-header-value]').required = !dynamic;
      row.querySelector('[data-header-value]').disabled = dynamic;
      row.querySelector('[data-header-attribute]').disabled = !dynamic;
    };
    row.querySelector('[data-header-source]').onchange = sync;
    row.querySelector('[data-remove-header]').onclick = () => { row.remove(); container.dispatchEvent(new Event('input', { bubbles: true })); };
    container.append(row); sync();
  }
  bindings.forEach(add);
  root.querySelector('#add-mcp-request-header').onclick = () => { add(); container.dispatchEvent(new Event('input', { bubbles: true })); };
}

export function readRequestHeaders(root) {
  return [...root.querySelectorAll('[data-header-binding]')].map(row => {
    const name = row.querySelector('[data-header-name]').value.trim(), source = row.querySelector('[data-header-source]').value;
    if (!name) throw new Error('请填写附加请求头名称，或移除空行。');
    return { name, source, ...(source === 'static' ? { value: row.querySelector('[data-header-value]').value } : { attribute: row.querySelector('[data-header-attribute]').value }) };
  });
}
