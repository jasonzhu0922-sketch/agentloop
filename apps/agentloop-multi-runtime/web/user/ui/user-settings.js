const icons = {
  account: '<circle cx="12" cy="8" r="3.5"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
  security: '<rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  preferences: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  memory: '<path d="M9 4a4 4 0 0 0-6 4 4 4 0 0 0 0 7 4 4 0 0 0 6 5m6-16a4 4 0 0 1 6 4 4 4 0 0 1 0 7 4 4 0 0 1-6 5M9 3v18m6-18v18M5 9h4m6 6h4"/>',
  connectors: '<path d="M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4"/>',
  models: '<rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 9h6v6H9zM9 1v4m6-4v4M9 19v4m6-4v4M1 9h4m-4 6h4m14-6h4m-4 6h4"/>',
  arrow: '<path d="m9 5 7 7-7 7"/>',
  device: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.account}</svg>`;
const node = (tag, className, text) => { const value = document.createElement(tag); if (className) value.className = className; if (text !== undefined) value.textContent = text; return value; };
const tabs = [['account', '账户资料'], ['security', '密码与安全'], ['preferences', '个人偏好'], ['memory', '记忆'], ['connectors', '个人连接'], ['models', '本地模型']];

/** User settings owns its dialog only; it never changes a conversation or Run. */
export function createUserSettings({ trigger, mobileTrigger, getUser, client, onUserChange, theme, onPasswordChanged }) {
  let selected = 'account', busy = false, profileDraft, returnFocus = trigger;
  const triggers = [trigger, mobileTrigger].filter(Boolean);
  const dialog = node('dialog', 'user-settings-dialog'); dialog.id = 'user-settings';
  dialog.setAttribute('aria-labelledby', 'user-settings-title');
  const shell = node('div', 'us-shell');
  const rail = node('aside', 'us-rail');
  const eyebrow = node('span', 'us-eyebrow', 'YOUR WORKSPACE');
  const title = node('h2', '', '个人设置'); title.id = 'user-settings-title';
  const nav = node('div', 'us-nav'); nav.setAttribute('role', 'tablist'); nav.setAttribute('aria-label', '个人设置分类');
  const buttons = new Map();
  for (const [index, [id, label]] of tabs.entries()) {
    if (index === 3) nav.append(node('span', 'us-nav-group', '本地能力'));
    const button = node('button', 'us-nav-button'); button.type = 'button'; button.innerHTML = svg(id);
    button.append(node('span', '', label)); button.id = `us-tab-${id}`;
    button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', 'us-panel');
    button.addEventListener('click', () => select(id));
    button.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); const delta = ['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + delta + tabs.length) % tabs.length;
      select(tabs[next][0]); buttons.get(tabs[next][0]).focus();
    });
    buttons.set(id, button); nav.append(button);
  }
  const localNote = node('div', 'us-rail-note'); localNote.innerHTML = svg('device'); localNote.append(node('span', '', '个人数据，本机掌控'));
  rail.append(eyebrow, title, nav, localNote);
  const main = node('div', 'us-main');
  const close = node('button', 'us-close', '×'); close.type = 'button'; close.setAttribute('aria-label', '关闭个人设置'); close.addEventListener('click', () => dialog.close());
  const panel = node('section', 'us-panel'); panel.id = 'us-panel'; panel.setAttribute('role', 'tabpanel'); panel.tabIndex = 0;
  const feedback = node('p', 'us-feedback'); feedback.hidden = true;
  const footer = node('div', 'us-footer'); footer.append(node('span', '', '玄武 · AgentLoop'), node('span', '', '你的专属工作空间'));
  main.append(panel, feedback, footer); shell.append(rail, main, close); dialog.append(shell); document.body.append(dialog);

  function message(text, error = false) { feedback.textContent = text; feedback.hidden = false; feedback.classList.toggle('is-error', error); feedback.setAttribute('role', error ? 'alert' : 'status'); }
  function heading(title, description, tag) {
    const head = node('div', 'us-heading'); head.append(node('span', 'us-eyebrow', tag), node('h3', '', title), node('p', '', description)); panel.append(head);
  }
  function field(label, { value = '', type = 'text', autocomplete, minLength, maxLength, readOnly = false, help } = {}) {
    const row = node('label', 'us-field'); row.append(node('span', '', label));
    const input = node('input'); input.type = type; input.value = value; input.readOnly = readOnly; input.setAttribute('aria-label', label);
    if (!readOnly) input.required = true;
    if (autocomplete) input.autocomplete = autocomplete;
    if (minLength) input.minLength = minLength;
    if (maxLength) input.maxLength = maxLength;
    row.append(input); if (help) row.append(node('small', '', help)); return { row, input };
  }
  function saveButton(form, label = '保存修改') {
    const actions = node('div', 'us-actions'); const button = node('button', 'us-primary', label); button.type = 'submit'; actions.append(button); form.append(actions); return button;
  }
  async function save(button, operation) {
    if (busy) return;
    busy = true; button.disabled = true; const label = button.textContent; button.textContent = '正在保存…'; feedback.hidden = true;
    try { await operation(); } catch (error) { message(error.message, true); }
    finally { busy = false; button.disabled = false; button.textContent = label; }
  }
  async function responseBody(response) {
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(({ invalid_display_name: '用户名须为 2–40 个字符，不能包含换行或控制字符。', current_password_invalid: '当前密码不正确，请重新输入。', invalid_password: '新密码须为 12–256 位。', authentication_required: '登录已失效，请重新登录。', session_invalid: '登录已失效，请重新登录。', cloud_auth_rate_limited: '尝试过于频繁，请稍后再试。' })[body.error] || '暂时无法保存，请稍后重试。');
    return body;
  }
  function account() {
    heading('账户资料', '一个熟悉的名字，让每次相见都更亲切。', 'ACCOUNT');
    const user = getUser() || {};
    const card = node('div', 'us-profile'); const avatar = node('span', 'us-avatar', (user.displayName || user.email || '玄').slice(0, 1).toUpperCase());
    const copy = node('div'); copy.append(node('strong', '', user.displayName || '我的账号'), node('small', '', user.email || '')); card.append(avatar, copy); panel.append(card);
    const form = node('form', 'us-form');
    const name = field('用户名', { value: profileDraft ?? user.displayName ?? '', minLength: 2, maxLength: 40, autocomplete: 'nickname', help: '用于界面显示；登录邮箱保持不变。' });
    name.input.placeholder = '你希望如何被称呼'; name.input.addEventListener('input', () => { profileDraft = name.input.value; });
    const email = field('登录邮箱', { value: user.email, type: 'email', readOnly: true });
    const number = field('用户编号', { value: user.userNumber || '', readOnly: true, help: '由管理员维护。如需修改，请联系管理员。' });
    number.input.placeholder = '未设置';
    form.append(name.row, email.row, number.row); const button = saveButton(form);
    form.addEventListener('submit', event => { event.preventDefault(); void save(button, async () => {
      const body = await responseBody(await client.postJson('/v1/auth/profile', { displayName: name.input.value.trim() }));
      if (typeof body.user?.displayName !== 'string') throw new Error('资料响应不完整，请刷新重试。');
      onUserChange(body.user); profileDraft = body.user.displayName;
      avatar.textContent = body.user.displayName.slice(0, 1).toUpperCase(); copy.firstChild.textContent = body.user.displayName;
      message('账户资料已更新。');
    }); }); panel.append(form);
  }
  function security() {
    heading('密码与安全', '使用当前密码确认身份，再设置新的登录密码。', 'SECURITY');
    const form = node('form', 'us-form');
    const current = field('当前密码', { type: 'password', autocomplete: 'current-password', maxLength: 256 });
    const password = field('新密码', { type: 'password', autocomplete: 'new-password', minLength: 12, maxLength: 256, help: '12–256 位，建议结合字母、数字和符号。' });
    const confirm = field('确认新密码', { type: 'password', autocomplete: 'new-password', minLength: 12, maxLength: 256 });
    form.append(current.row, password.row, confirm.row);
    const note = node('div', 'us-info', '修改后，所有设备需要使用新密码重新登录。对话和文件会保留。'); form.append(note);
    const button = saveButton(form, '更新密码');
    form.addEventListener('submit', event => { event.preventDefault(); if (password.input.value !== confirm.input.value) { message('两次输入的新密码不一致。', true); return; }
      void save(button, async () => { const response = await client.postJson('/v1/auth/change-password', { currentPassword: current.input.value, newPassword: password.input.value });
        if (!response.ok) await responseBody(response);
        form.reset(); onPasswordChanged();
      });
    }); panel.append(form);
  }
  function preferences() {
    heading('个人偏好', '选择适合你的工作氛围。', 'PERSONALIZATION');
    panel.append(node('h4', 'us-section-label', '界面主题'));
    const choices = node('div', 'us-themes'); choices.setAttribute('role', 'group'); choices.setAttribute('aria-label', '界面主题');
    for (const [id, label] of [['light', '蓝白'], ['green', '清新绿'], ['dark', '深色']]) {
      const choice = node('button', 'us-theme'); choice.type = 'button'; choice.dataset.themeOption = id; choice.setAttribute('aria-pressed', String(theme.current() === id));
      const preview = node('span', `us-theme-preview us-preview-${id}`); preview.innerHTML = '<i></i><b><i></i><i></i><i></i></b>';
      const caption = node('span', 'us-theme-label', label); const check = node('span', 'us-theme-check'); check.innerHTML = svg('check'); caption.append(check); choice.append(preview, caption);
      choice.addEventListener('click', () => { const saved = theme.choose(id); for (const item of choices.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === choice)); message(saved ? '主题已保存到当前浏览器。' : '主题已应用，但浏览器存储已满，暂未保存。', !saved); }); choices.append(choice);
    }
    panel.append(choices, node('p', 'us-muted', '即时生效，保存在当前浏览器。'));
    const card = node('div', 'us-feature-note'); card.append(node('h4', '', '回复与工作偏好'), node('p', '', '称呼、表达习惯与长期偏好将由本地代理保存和管理。接入后可在这里维护。')); panel.append(card);
  }
  function localBanner() {
    const banner = node('div', 'us-local-banner'); const mark = node('span', 'us-device-mark'); mark.innerHTML = svg('device'); const text = node('div'); text.append(node('strong', '', '本地代理尚未连接'), node('p', '', '连接后，在本机管理记忆、个人连接与本地模型。')); banner.append(mark, text, node('span', 'us-badge', '未连接')); panel.append(banner);
  }
  function memory() {
    heading('记忆', '让长期积累留在自己的设备上。', 'MEMORY'); localBanner();
    const row = node('div', 'us-setting-row'); const copy = node('div'); copy.append(node('strong', '', '启用个人记忆'), node('p', '', '在本机保存和召回经过确认的偏好与经验。'));
    const toggle = node('input', 'us-switch'); toggle.type = 'checkbox'; toggle.disabled = true; toggle.setAttribute('aria-label', '启用个人记忆'); row.append(copy, toggle);
    panel.append(row, node('p', 'us-muted', '本地代理接入后可配置。当前云端工作台未启用个人记忆。'));
  }
  function connectors() {
    heading('个人连接', '把常用工具接入工作流，凭据由本机保管。', 'CONNECTIONS'); localBanner();
    const list = node('div', 'us-connectors');
    for (const [key, name, description, state] of [['mail', '126 邮箱', '已有只读模块，等待本地代理接入。', '待连接'], ['feishu', '飞书', '个人授权与接入流程待完善。', '待接入'], ['wps', 'WPS', '个人授权与接入流程待完善。', '待接入']]) {
      const card = node('div', 'us-connector'); const icon = node('span', `us-connector-icon us-connector-${key}`, key === 'mail' ? '@' : key === 'feishu' ? '飞' : 'W');
      const content = node('div'); content.append(node('strong', '', name), node('p', '', description)); card.append(icon, content, node('span', 'us-badge', state)); list.append(card);
    }
    panel.append(list, node('div', 'us-info', '此处不收集邮箱授权码、访问令牌或其他个人凭据。本地代理接入前，没有已连接的个人服务。'));
  }
  function models() {
    heading('本地模型', '让设备上的模型成为工作伙伴。', 'LOCAL MODELS'); localBanner();
    const card = node('div', 'us-model-roadmap'); const icon = node('span', 'us-model-icon'); icon.innerHTML = svg('models');
    card.append(icon, node('h4', '', '本地模型代理'), node('p', '', '后续通过本地代理接入设备上的模型，在本机管理服务地址与访问凭据。'), node('span', 'us-badge', '规划中')); panel.append(card);
    panel.append(node('p', 'us-muted', '当前对话仍使用工作台中选择的已授权模型。'));
  }
  function select(id) {
    if (busy) return;
    selected = id; feedback.hidden = true;
    for (const [key, button] of buttons) { button.setAttribute('aria-selected', String(key === id)); button.tabIndex = key === id ? 0 : -1; }
    panel.setAttribute('aria-labelledby', `us-tab-${id}`); panel.replaceChildren();
    ({ account, security, preferences, memory, connectors, models })[id](); panel.scrollTop = 0;
  }
  function open(tab = 'account') {
    if (!getUser()) return;
    profileDraft = undefined; select(tab); if (!dialog.open) dialog.showModal();
  }
  for (const target of triggers) target.addEventListener('click', () => { returnFocus = target; open(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) { const box = dialog.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close(); } });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    panel.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; }); profileDraft = undefined;
    const target = returnFocus.getClientRects().length ? returnFocus : triggers.find(button => button.getClientRects().length);
    target?.focus({ preventScroll: true });
  });
  function identityReady() {
    const loading = document.getElementById('user-settings-loading');
    const requested = Boolean(loading?.hidePopover && loading.matches(':popover-open'));
    if (requested) loading.hidePopover();
    for (const target of triggers) target.removeAttribute('popovertarget');
    if (requested) open();
  }
  return { open, identityReady, get selected() { return selected; } };
}
