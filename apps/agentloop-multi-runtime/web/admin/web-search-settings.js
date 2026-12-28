import { escape as e } from './console-ui.js';
const authLabels = { bearer: 'Bearer Token', 'bws-hmac-sha256': 'AK / SK 签名（BWS HMAC-SHA256）', api_key_header: 'API Key 请求头', query_parameter: 'API Key 查询参数', none: '无需认证' };

const json = value => value === undefined ? '' : JSON.stringify(value, null, 2);
export function searchSettingsFields(search, defaults) {
  const request = search.searchRequest ?? defaults.request;
  return `<label>认证方式<select id="search-auth">${Object.entries(authLabels).map(([value,label]) => `<option value="${value}">${e(label)}</option>`).join('')}</select></label>
    <label>搜索端点<input id="search-endpoint" type="url" value="${e(search.searchEndpoint ?? '')}" placeholder="填写搜索接口的完整 HTTP / HTTPS 地址" maxlength="4096"><small>请求和响应参数按接口要求填写；留空且无需认证时使用内置网页搜索。</small></label>
    <label id="search-engine-row">内置网页引擎<select id="search-engine"><option value="baidu">百度</option><option value="bing">Bing</option></select></label>
    <label id="search-auth-name-row">认证参数名<input id="search-auth-name" maxlength="100" value="${e(search.searchAuth?.name ?? '')}" placeholder="X-API-Key 或 key"></label>
    <label id="search-key-row"><span id="search-key-label">API Key</span><input id="search-key" type="password" autocomplete="new-password" maxlength="4096" placeholder="${search.credentialConfigured ? '已配置，留空保留原 Key' : '填写 API Key / AK'}"><small>凭据加密保存，不回显；更改端点或认证方式后重新填写。</small></label>
    <label id="search-secret-row">Secret Key（SK）<input id="search-secret" type="password" autocomplete="new-password" maxlength="4096" placeholder="${search.secretKeyConfigured ? '已配置，留空保留原 SK' : '填写 SK'}"><small>BWS 的日期、nonce、摘要和签名由 Runtime 每次生成。</small></label>
    <details id="search-advanced" open><summary>请求与响应参数</summary>
      <p class="muted small">参数按目标接口填写。动态值使用 {"binding":"query"} 或 {"binding":"numResults"}；凭据填写在认证区域。</p>
      <label>HTTP 方法<select id="search-method"><option value="POST">POST JSON</option><option value="GET">GET 查询参数</option></select></label>
      <label>请求超时（毫秒）<input id="search-timeout" type="number" min="1000" max="120000" step="1" value="${e(request.timeoutMs ?? '')}" placeholder="默认 30000"></label>
      <label>固定请求头（JSON 对象）<textarea id="search-headers" rows="3" maxlength="16000" spellcheck="false" placeholder='{"X-Region":"baowu"}'>${e(json(request.headers))}</textarea></label>
      <label>查询参数（JSON 对象）<textarea id="search-query-params" rows="4" maxlength="16000" spellcheck="false" placeholder='{"q":{"binding":"query"},"limit":{"binding":"numResults"}}'>${e(json(request.query))}</textarea></label>
      <label>JSON 请求体模板<textarea id="search-body" rows="6" maxlength="32000" spellcheck="false" placeholder='{"query":{"binding":"query"},"count":{"binding":"numResults"}}'>${e(json(request.body))}</textarea><small>填写静态参数及搜索词、数量绑定；认证方式不会改变请求体。GET 请求不发送请求体。</small></label>
      <label>响应映射（JSON 对象）<textarea id="search-response" rows="8" maxlength="16000" spellcheck="false" placeholder='{"itemsPointer":"/results","urlPointer":"/url","titlePointer":"/title","snippetPointer":"/snippet"}'>${e(json(search.searchResponse ?? defaults.response))}</textarea><small>路径使用 JSON Pointer。可设置 success: {"pointer":"/code","equals":"200"} 和 errorMessagePointer；结果数组缺失或业务失败会直接报错。</small></label>
    </details>`;
}
export function bindSearchSettings(root, search) {
  const $ = id => root.querySelector('#' + id);
  $('search-auth').value = search.searchAuth?.kind ?? 'none';
  $('search-engine').value = search.searchEngine ?? 'baidu';
  $('search-method').value = search.searchRequest?.method ?? 'POST';
  const sync = () => {
    const auth = $('search-auth').value;
    $('search-engine-row').hidden = !!$('search-endpoint').value.trim();
    $('search-auth-name-row').hidden = !['api_key_header', 'query_parameter'].includes(auth);
    $('search-key-row').hidden = auth === 'none';
    $('search-secret-row').hidden = auth !== 'bws-hmac-sha256';
    $('search-key-label').textContent = auth === 'bws-hmac-sha256' ? 'Access Key（AK）' : 'API Key';
    $('search-body').disabled = $('search-method').value === 'GET';
  };
  $('search-auth').onchange = () => { $('search-key').value = ''; $('search-secret').value = ''; sync(); };
  $('search-endpoint').oninput = sync;
  $('search-method').onchange = sync;
  sync();
}
export function readSearchSettings(root) {
  const $ = id => root.querySelector('#' + id);
  const parse = (id, label) => {
    const text = $(id).value.trim(); if (!text) return undefined;
    let value; try { value = JSON.parse(text); } catch { throw new Error(label + '必须是有效的 JSON 对象。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + '必须是 JSON 对象。');
    return value;
  };
  const authKind = $('search-auth').value, searchAuth = { kind: authKind, ...(['api_key_header', 'query_parameter'].includes(authKind) ? { name: $('search-auth-name').value.trim() } : {}) };
  const method = $('search-method').value, headers = parse('search-headers', '请求头'), query = parse('search-query-params', '查询参数'), body = method === 'POST' ? parse('search-body', '请求体') : undefined;
  const response = parse('search-response', '响应映射'), timeout = $('search-timeout').value;
  const request = { ...(method === 'POST' ? {} : { method }), ...(headers === undefined ? {} : { headers }), ...(query === undefined ? {} : { query }), ...(body === undefined ? {} : { body }), ...(timeout === '' ? {} : { timeoutMs: Number(timeout) }) };
  const endpoint = $('search-endpoint').value.trim();
  return { enabled: root.querySelector('#search-enabled').checked, searchAuth,
    ...(endpoint ? { searchEndpoint: endpoint,
      ...(authKind === 'none' ? {} : { searchApiKey: $('search-key').value }),
      ...(authKind === 'bws-hmac-sha256' ? { searchSecretKey: $('search-secret').value } : {}),
      ...(Object.keys(request).length ? { searchRequest: request } : {}),
      ...(response === undefined ? {} : { searchResponse: response }) }
      : { searchEngine: $('search-engine').value }) };
}
