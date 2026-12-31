export const searchErrors = {
  web_search_api_key_required: '请填写 API Key。更换端点或认证方式后需要重新填写。',
  web_search_secret_key_required: '请填写签名用的 Secret Key。',
  web_search_credentials_missing: '搜索凭据缺失，请重新填写。',
  web_search_model_required: '请填写提供联网搜索的模型 ID。',
  web_search_endpoint_required: '请填写完整的搜索端点。',
  web_search_auth_invalid: '请检查认证方式和认证参数名。',
  web_search_request_invalid: '请检查请求参数，确保搜索词绑定正确、请求头不含认证信息，超时为 1000 至 120000 毫秒。',
  web_search_response_invalid: '请检查响应映射。接口需返回包含来源链接的结果数组，纯文本回答无法用作搜索结果。',
  web_search_configuration_invalid: '搜索配置无效，请检查端点、认证和请求参数。',
  web_search_auth_failed: '认证失败，请检查凭据和接口权限。',
  web_search_quota_exceeded: '接口要求付费或限制了请求频率，请检查账户额度和限流设置。',
  web_search_test_failed: '测试失败，请核对端点、模型 ID、请求参数和服务可用性。',
  web_search_json_invalid: '请在高级设置中填写有效的 JSON 对象。',
  web_search_duplicate_model: '请在模型 ID 栏设置模型，并删除请求体中的 model 字段。',
};

const query = { binding: 'query' };
const mappings = {
  annotations: { itemsPointer: '/choices/0/message/annotations', urlPointer: '/url_citation/url', titlePointer: '/url_citation/title' },
  search_results: { itemsPointer: '/search_results', urlPointer: '/url', titlePointer: '/title' },
  results: { itemsPointer: '/results', titlePointer: '/title', urlPointer: '/url', snippetPointer: '/snippet' },
};

function readObject(editor) {
  if (!editor.value.trim()) return undefined;
  try {
    const value = JSON.parse(editor.value);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new Error('web_search_json_invalid');
}

export function createSearchForm(config, enabled, { el, input, field, jsonEditor }) {
  function select(items, value) {
    const control = el('select');
    for (const [id, title] of Object.entries(items)) {
      const option = el('option', title);
      option.value = id;
      control.append(option);
    }
    control.value = value;
    return control;
  }
  const saved = config.searchProvider ?? config.searchEngine ?? (config.searchEndpoint
    ? (typeof config.searchRequest?.body?.model === 'string' ? 'model' : 'http') : config.enabled ? 'baidu' : 'model');
  const service = select({ model: '自定义联网模型（Chat Completions）', http: '自定义搜索 API', bocha: 'Bocha', baidu: 'Baidu', bing: 'Bing' }, saved);
  const fields = el('div', undefined, 'web-search-fields');
  const serviceField = field('搜索服务', service);
  let read;
  function render() {
    const type = service.value, modelMode = type === 'model', custom = modelMode || type === 'http';
    const current = type === saved ? config : {};
    fields.replaceChildren(serviceField);
    const endpoint = input(current.searchEndpoint ?? (type === 'bocha' ? 'https://api.bochaai.com/v1/web-search' : ''));
    endpoint.maxLength = 4096;
    endpoint.placeholder = modelMode ? 'https://api.example.com/v1/chat/completions' : custom ? 'https://api.example.com/search' : '留空使用默认端点';
    const model = input(modelMode ? current.searchRequest?.body?.model ?? '' : '');
    model.placeholder = '填写服务商提供的联网模型 ID';
    fields.append(field('搜索端点', endpoint));
    if (modelMode) fields.append(field('模型 ID', model));

    const initialAuth = current.searchAuth?.kind ?? (custom && current.searchEndpoint && !current.credentialConfigured ? 'none' : 'bearer');
    const auth = select({ bearer: 'Bearer Token', api_key_header: 'API Key 请求头', query_parameter: 'API Key 查询参数', 'bws-hmac-sha256': 'AK / SK 签名（BWS）', none: '无需认证' }, initialAuth);
    const name = input(current.searchAuth?.name ?? '');
    name.placeholder = 'X-API-Key 或 key';
    const key = input('', 'password'), secret = input('', 'password');
    for (const item of [key, secret]) { item.maxLength = 4096; item.autocomplete = 'new-password'; }
    const keyField = field('API Key', key), secretField = field('Secret Key（SK）', secret), nameField = field('认证参数名', name);
    if (custom) fields.append(field('认证方式', auth), nameField);
    fields.append(keyField, secretField);
    const named = () => ['api_key_header', 'query_parameter'].includes(auth.value);
    function syncAuth() {
      const signed = auth.value === 'bws-hmac-sha256';
      keyField.hidden = auth.value === 'none';
      keyField.firstElementChild.textContent = signed ? 'Access Key（AK）' : 'API Key';
      nameField.hidden = !named();
      secretField.hidden = !signed;
      const same = endpoint.value.trim() === (current.searchEndpoint ?? '') && auth.value === initialAuth
        && (!named() || name.value.trim() === current.searchAuth?.name);
      key.placeholder = same && current.credentialConfigured ? '已配置，留空保持不变' : custom || type === 'bocha' ? '填写访问凭据' : '可选';
      secret.placeholder = same && current.secretKeyConfigured ? '已配置，留空保持不变' : '填写 SK';
    }
    auth.onchange = () => { key.value = secret.value = ''; syncAuth(); };
    endpoint.oninput = name.oninput = syncAuth;
    syncAuth();
    read = () => {
      const searchEndpoint = endpoint.value.trim();
      if (enabled.checked && !searchEndpoint && (custom || type === 'bocha')) throw new Error('web_search_endpoint_required');
      return { enabled: enabled.checked, searchEndpoint,
        ...(auth.value !== 'none' && key.value.trim() ? { searchApiKey: key.value.trim() } : {}),
        ...(auth.value === 'bws-hmac-sha256' && secret.value.trim() ? { searchSecretKey: secret.value.trim() } : {}),
        ...(custom ? { searchAuth: { kind: auth.value, ...(named() ? { name: name.value.trim() } : {}) } } : { searchProvider: type }) };
    };
    if (!custom) return;

    const request = current.searchRequest ?? {};
    const method = select({ POST: 'POST JSON', GET: 'GET 查询参数' }, request.method ?? 'POST');
    const timeout = input(request.timeoutMs ?? '', 'number');
    timeout.min = 1000; timeout.max = 120000; timeout.placeholder = '默认 30000';
    const headers = jsonEditor(request.headers ?? {}, 2);
    const params = jsonEditor(request.query ?? {}, 3);
    const template = { ...(request.body ?? (modelMode ? { messages: [{ role: 'user', content: query }], web_search_options: {} } : { query, count: { binding: 'numResults' } })) };
    if (modelMode) delete template.model;
    const body = jsonEditor(template, 8);
    const bodyField = field(modelMode ? '请求体（自动加入 model）' : '请求体', body);
    const mapping = current.searchResponse ?? (modelMode ? mappings.annotations : mappings.results);
    const preset = Object.keys(mappings).find(id => Object.keys(mapping).length === Object.keys(mappings[id]).length
      && Object.entries(mapping).every(([key, value]) => mappings[id][key] === value)) ?? 'custom';
    const format = select({ annotations: 'OpenAI 引用 · annotations', search_results: '来源列表 · search_results', results: '搜索结果 · results', custom: '自定义 JSON Pointer' }, preset);
    const response = jsonEditor(mapping, 6);
    const responseField = field('响应映射', response);
    responseField.hidden = preset !== 'custom';
    format.onchange = () => { responseField.hidden = format.value !== 'custom'; };
    const details = el('details', undefined, 'web-search-advanced');
    details.append(el('summary', '高级设置 · 请求参数与超时'));
    const advanced = el('div', undefined, 'web-search-fields');
    const help = el('p', '使用 {"binding":"query"} 绑定搜索词，{"binding":"numResults"} 绑定结果数。以下 JSON 会原样保存在本机，请将密钥填在认证区域。');
    advanced.append(help);
    if (!modelMode) advanced.append(field('HTTP 方法', method));
    advanced.append(field('超时（毫秒）', timeout), field('固定请求头', headers), field('查询参数', params), bodyField);
    bodyField.hidden = method.value === 'GET';
    method.onchange = () => {
      bodyField.hidden = method.value === 'GET';
      if (bodyField.hidden && params.value === '{}') params.value = JSON.stringify({ q: query }, null, 2);
    };
    details.append(advanced);
    const formatField = field('返回格式', format);
    formatField.classList.add('web-search-format');
    fields.append(formatField, responseField, el('p', modelMode
      ? '模型需支持联网搜索并返回来源链接。默认请求包含 web_search_options，可在高级设置中按服务商要求修改。'
      : '按接口文档设置请求参数和结果数组路径。每条结果都需要包含网页链接。'), details);
    const connection = read;
    read = () => {
      const base = connection();
      if (modelMode && enabled.checked && !model.value.trim()) throw new Error('web_search_model_required');
      const data = method.value === 'GET' ? undefined : readObject(body);
      if (modelMode && data && Object.hasOwn(data, 'model')) throw new Error('web_search_duplicate_model');
      const searchResponse = format.value === 'custom' ? readObject(response) : mappings[format.value];
      if (!searchResponse) throw new Error('web_search_response_invalid');
      return { ...base, searchResponse, searchRequest: {
        method: method.value, headers: readObject(headers), query: readObject(params),
        body: modelMode ? { ...data, model: model.value.trim() } : data,
        timeoutMs: timeout.value ? Number(timeout.value) : undefined,
      } };
    };
  }
  function syncEnabled() {
    fields.querySelectorAll('input,textarea,select').forEach(control => { control.disabled = !enabled.checked; });
  }
  service.onchange = render;
  enabled.onchange = syncEnabled;
  render(); syncEnabled();
  return { fields, read: () => read() };
}
