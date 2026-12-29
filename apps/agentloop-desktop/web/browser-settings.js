export async function renderBrowserSettings({ container, api, perform, message, onSaved }) {
  const state = await api('/api/browser');
  const node = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; return e; };
  const section = node('section'); section.className = 'capability-card'; section.dataset.browserSettings = '';
  section.append(node('strong', '浏览器控制 · Vercel agent-browser'));
  section.append(node('p', '使用 Vercel agent-browser 的独立专用 Chrome 与宿主适配 Skill。启用后，服务重启后的首次登录会在 Runtime 启动前自动准备新的专用浏览器；不会附加日常 Chrome。网页内容由当前任务选用的模型处理；截图保存不代表模型已收到图像。'));
  if (state.preparationError) section.append(node('p', `浏览器准备失败：${state.preparationError}。请检查组件后重新连接并应用到 Runtime。`));
  const enabled = node('input'); enabled.type = 'checkbox'; enabled.checked = state.enabled;
  const label = node('label', '启用浏览器控制 '); label.prepend(enabled); section.append(label);
  const origins = node('textarea'); origins.rows = 3; origins.value = state.origins.join('\n'); origins.placeholder = '留空允许所有网站；填写时每行一个，例如 https://example.com'; origins.setAttribute('aria-label', '允许操作的网站');
  const sites = node('label', '允许操作的网站（可选，每行一个完整网站地址）'); sites.append(origins); section.append(sites);
  section.append(node('p', '留空允许所有网站；填写后仅允许列表中的网站（协议、域名和端口须匹配）。'));
  const applied = state.appliedRuntimes.filter(runtime => runtime.effective).length;
  section.append(node('p', applied ? `已应用到 ${applied} 个 Runtime。` : '尚未应用到运行中的 Runtime。'));
  section.append(node('p', state.connected ? `已连接专用 Chrome（${state.product || '版本未知'}）` : '当前未连接浏览器。'));
  section.append(node('p', state.componentAvailable ? '保存并连接后，请在 Runtime 管理中停止并启动需要使用的实例；有活动任务时需等待。关闭立即撤销现有实例的浏览器权限。' : '本机尚未配置独立浏览器组件。可以保存偏好；连接需由本机安装包或开发配置提供组件。'));
  const button = (text, action, disabled = false) => { const b = node('button', text); b.type = 'button'; b.disabled = disabled; b.onclick = () => void perform(action); section.append(b); };
  button('保存浏览器设置', async () => {
    await api('/api/browser', { enabled: enabled.checked, origins: origins.value.split('\n').map(s => s.trim()).filter(Boolean), revision: state.configuredRevision });
    await onSaved(); message('浏览器设置已保存。启用后请连接并应用到 Runtime。');
  });
  button('启动并连接专用 Chrome', async () => {
    await api('/api/browser/connect', {}); await onSaved(); message('专用 Chrome 已连接，请在 Runtime 管理中应用。');
  }, !state.enabled || state.connected || state.dedicatedBrowserRunning || !state.componentAvailable);
  button('断开并关闭专用 Chrome', async () => {
    await api('/api/browser/disconnect', {}); await onSaved(); message('已断开，现有任务的浏览器权限已撤销。');
  }, !state.connected && !state.dedicatedBrowserRunning);
  container.append(section);
}
