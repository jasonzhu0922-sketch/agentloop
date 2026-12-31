function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export async function renderBrowserSettings({ container, api, perform, message, setDirty }) {
  const section = node('section', 'browser-settings');
  section.dataset.browserSettings = '';
  const button = (text, action, style) => {
    const control = node('button', style, text);
    control.type = 'button';
    control.onclick = () => void perform(action);
    return control;
  };

  // Render saved preferences and connection status from the same host response.
  function render(state) {
    const toggle = node('label', 'browser-toggle');
    const title = node('span');
    title.append(node('strong', '', '启用浏览器控制'), node('small', '', 'Vercel agent-browser'));
    const enabled = node('input', 'browser-switch');
    enabled.type = 'checkbox';
    enabled.setAttribute('role', 'switch');
    enabled.setAttribute('aria-label', '启用浏览器控制');
    enabled.checked = state.enabled;
    toggle.append(title, enabled);

    const connection = node('div', 'browser-connection');
    const info = node('div');
    const running = state.connected || state.dedicatedBrowserRunning;
    const applied = state.appliedRuntimes.filter(runtime => runtime.effective).length;
    const status = state.connected ? '已连接' : state.connecting ? '正在连接' : state.paused ? '已暂停' : running ? '连接已中断' :
      !state.componentAvailable ? '组件不可用' : state.preparationError ? '启动失败' : '未连接';
    const summary = node('div', 'browser-summary');
    summary.append(node('strong', '', '专用 Chrome'), node('span', state.connected ? 'online' : '', status));
    if (state.connected && state.product) summary.title = state.product;
    const hint = node('small');
    info.append(summary, hint);
    if (state.preparationError) info.append(node('small', 'browser-error', state.preparationError));
    const actionLabel = running ? (state.connected ? '断开连接' : '关闭 Chrome') : '启动并连接';
    const action = button(actionLabel, async () => {
      action.textContent = running ? '正在关闭…' : '正在连接…';
      try {
        render(await api(running ? '/api/browser/disconnect' : '/api/browser/connect', {}));
        message(running ? '已关闭专用 Chrome，现有任务的浏览器权限已撤销。' : '');
      } finally {
        action.textContent = actionLabel;
      }
    }, 'browser-session-action');
    connection.append(info, action);

    const sites = node('div', 'browser-sites');
    const heading = node('div', 'browser-sites-heading');
    const siteLabel = node('label', '', '允许操作的网站');
    siteLabel.htmlFor = 'browser-origins';
    const count = node('span');
    heading.append(siteLabel, count);
    const help = node('small', '', '每行一个地址，协议、域名和端口须匹配。留空允许访问所有 HTTP 和 HTTPS 网站。');
    help.id = 'browser-origins-help';
    const origins = node('textarea');
    origins.id = siteLabel.htmlFor;
    origins.rows = 4;
    origins.spellcheck = false;
    origins.setAttribute('autocapitalize', 'off');
    origins.setAttribute('aria-describedby', help.id);
    origins.placeholder = 'https://example.com\nhttps://docs.example.com:8443';
    origins.value = state.origins.join('\n');
    sites.append(heading, help, origins);

    const footer = node('div', 'browser-footer');
    const notice = node('small');
    notice.setAttribute('role', 'status');
    const actions = node('div', 'capability-actions');
    const reset = button('重新读取', async () => {
      render(await api('/api/browser'));
      message('');
    });
    const readSites = () => origins.value.split('\n').map(s => s.trim()).filter(Boolean);
    const save = button('保存设置', async () => {
      const saved = await api('/api/browser', {
        enabled: enabled.checked, origins: readSites(), revision: state.configuredRevision,
      });
      render(saved);
      message(saved.enabled ? '浏览器设置已保存。' : '浏览器控制已关闭，现有权限已撤销。');
    }, 'primary');
    actions.append(reset, save);
    footer.append(notice, actions);

    const details = node('details', 'browser-notes');
    details.append(node('summary', '', '连接与权限说明'),
      node('p', '', '启用后自动连接专用 Chrome，意外断开时自动重连。新任务直接使用当前连接。主动断开后暂停自动重连。'),
      node('p', '', '关闭并保存会立即撤销浏览器权限。网页内容由当前任务的模型处理，保存截图不代表模型已读取图像。'));

    function sync() {
      const entries = readSites();
      const dirty = enabled.checked !== state.enabled || entries.join('\n') !== state.origins.join('\n');
      setDirty(dirty);
      count.textContent = entries.length + ' / 30';
      count.classList.toggle('browser-error', entries.length > 30);
      save.disabled = !dirty || entries.length > 30;
      reset.textContent = dirty ? '放弃更改' : '重新读取';
      action.disabled = dirty || state.connecting || (!running && (!state.enabled || !state.componentAvailable));
      notice.textContent = entries.length > 30 ? '最多允许 30 个网站。' :
        dirty && running ? '保存后将关闭当前连接并撤销现有权限。' : dirty ? '有未保存的更改' : '';
      hint.textContent = connectionHint(dirty);
    }
    function connectionHint(dirty) {
      if (state.connected) return applied ? '已应用到 ' + applied + ' 个 Runtime' : '新任务将使用当前连接。';
      if (state.connecting || running) return '正在自动连接专用 Chrome。';
      if (!state.componentAvailable) return '请检查本机 Chrome 和浏览器组件，仍可保存设置。';
      if (dirty) return '请先保存或放弃更改。';
      if (!state.enabled) return '启用并保存后自动连接。';
      if (state.paused) return '已主动断开，启动后恢复自动重连。';
      return '将自动重试连接，也可以立即重试。';
    }
    const edit = () => { message(''); sync(); };
    enabled.onchange = edit;
    origins.oninput = edit;
    section.replaceChildren(toggle, connection, sites, footer, details);
    sync();
    // A recovery can finish while settings are open. Preserve unsaved edits and focus.
    if (state.enabled && state.componentAvailable && !state.paused) {
      const refresh = async () => {
        if (!section.isConnected || !toggle.isConnected) return;
        if (!document.hidden && section.getClientRects().length && save.disabled && !enabled.disabled) {
          try {
            const next = await api('/api/browser');
            if (toggle.isConnected && !enabled.disabled && enabled.checked === state.enabled &&
                origins.value === state.origins.join('\n') && JSON.stringify(next) !== JSON.stringify(state)) {
              render(next);
              return;
            }
          } catch { /* A subsequent status read can recover without discarding edits. */ }
        }
        setTimeout(refresh, 3000);
      };
      setTimeout(refresh, 3000);
    }
  }

  render(await api('/api/browser'));
  container.append(section);
}
