import { createRouterClient } from '../api/router-client.js';

const tokenKey = 'agentloop.multi-runtime.auth-token.v1';
const userKey = 'agentloop.multi-runtime.active-user.v1';
const $ = id => document.getElementById(id);
const client = createRouterClient({ baseUrl: globalThis.AGENTLOOP_ROUTER_URL || '/api', tokenProvider: () => sessionStorage.getItem(tokenKey) });
let ready = false, submitting = false;
const error = message => { $('password-error').textContent = message; $('password-error').hidden = false; };
const login = () => location.replace('/login?next=%2Fchange-password');

async function initialize() {
  if (!sessionStorage.getItem(tokenKey)) { login(); return; }
  try {
    const response = await client.request('/v1/auth/me');
    if (response.status === 401) { login(); return; }
    if (!response.ok) throw new Error('暂时无法确认登录状态，请刷新重试。');
    const body = await response.json();
    $('account-label').textContent = body.user.email;
    ready = true; $('password-submit').disabled = false;
  } catch (cause) { error(cause.message); }
}
$('password-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!ready || submitting) return;
  $('password-error').hidden = true;
  if ($('new-password').value !== $('confirm-password').value) { error('两次输入的新密码不一致。'); return; }
  submitting = true; $('password-submit').disabled = true;
  try {
    const response = await client.postJson('/v1/auth/change-password', { currentPassword: $('current-password').value, newPassword: $('new-password').value });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if (response.status === 401) { login(); return; }
      throw new Error(({ current_password_invalid: '当前密码不正确。', invalid_password: '新密码须为 12–256 位。', cloud_auth_rate_limited: '尝试过于频繁，请稍后重试。', rate_limited: '尝试过于频繁，请稍后重试。' })[body.error] || '暂时无法修改密码，请稍后重试。');
    }
    $('password-form').reset();
    sessionStorage.removeItem(tokenKey); sessionStorage.removeItem(userKey);
    location.replace('/login?password=changed');
  } catch (cause) { error(cause.message); }
  finally { submitting = false; $('password-submit').disabled = false; }
});
void initialize();
