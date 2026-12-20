import { escape as e, badge, dateTime } from './console-ui.js';
import { card, table } from './console-views.js';
import { requestHeadersFields, bindRequestHeaders, readRequestHeaders } from './mcp-request-headers.js';
export function mcpPickerMarkup(snapshot, keys = []) {
  const catalog = snapshot.integrations?.mcpServers ?? [], selected = new Set(keys);
  const rows = [...catalog, ...keys.filter(key => !catalog.some(server => server.key === key)).map(key => ({ key, displayName: key, enabled: false }))];
  return `<fieldset class="skill-picker"><legend>MCP 服务</legend><p class="muted small">从管理端登记的目录中选择此 Agent 需要的 MCP。新增或修改连接需重启 Runtime Host；取消选择立即阻止后续调用。</p>${rows.length ? rows.map(server => `<label class="skill-choice"><input type="checkbox" data-mcp-key="${e(server.key)}" ${selected.has(server.key) ? 'checked' : ''} ${!server.enabled && !selected.has(server.key) ? 'disabled' : ''}><span><strong>${e(server.displayName)}</strong><small>${e(server.key)}${server.enabled ? '' : ' · 已停用或移除，可取消选择'}</small></span></label>`).join('') : '<p class="skill-picker-note">尚未登记 MCP，请先前往 <a href="/admin/mcp">MCP 管理</a>。</p>'}</fieldset>`;
}
export const selectedMcpKeys = root => [...root.querySelectorAll('[data-mcp-key]:checked')].map(input => input.dataset.mcpKey);
export function createIntegrationsController({ api, perform, notify, openForm, confirm, pageKey }) {
  let config, probeRuntimeId;
  const $ = id => document.getElementById(id);
  const authLabels = { none: '无需认证', bearer: 'Bearer Token', api_key_header: 'API Key 请求头', query_parameter: 'URL 查询参数' };
  const note = '<p class="note">保存后重启 Runtime Host 加载配置。停用、删除或更改连接会立即阻止已加载旧配置的后续调用；已完成的请求不受影响。</p>';
  function view() { return '<div id="integrations-content" aria-live="polite">正在加载服务配置…</div>'; }
  async function save(body) { config = await api('/integrations', { expectedRevision: config.revision, ...body }); draw(); notify('配置已保存，请重启对应 Runtime Host 加载'); }
  function runtimePicker(id) {
    const nodes = config.probeRuntimes ?? [];
    if (!nodes.some(node => node.id === probeRuntimeId && node.status === 'ready')) probeRuntimeId = nodes.find(node => node.status === 'ready')?.id;
    return `<label>测试实例<select id="${id}" data-probe-runtime>${probeRuntimeId ? '' : '<option value="">暂无就绪实例</option>'}${nodes.map(node => `<option value="${e(node.id)}" ${node.id === probeRuntimeId ? 'selected' : ''} ${node.status !== 'ready' ? 'disabled' : ''}>${e(node.id)}${node.status === 'ready' ? '' : ' · 当前不可用'}</option>`).join('')}</select><small>从实际 Runtime 发起测试，仅证明所选实例当前的连通性。</small></label>`;
  }
  const probeDisabled = () => (config.probeRuntimes ?? []).some(node => node.status === 'ready') ? '' : 'disabled';
  function bindProbeScope(root, resultId) {
    const result = $(resultId);
    const invalidate = () => { result.dataset.generation = String(Number(result.dataset.generation || 0) + 1); result.className = 'integration-probe-result'; result.textContent = '配置或测试条件已修改，请重新测试。'; };
    root.addEventListener('input', invalidate); root.addEventListener('change', invalidate);
    root.querySelector('[data-probe-runtime]')?.addEventListener('change', event => { probeRuntimeId = event.target.value; });
  }
  async function testProbe(readBody, button, resultId, draft) {
    if (button.disabled) return;
    const target = $(resultId), generation = String(Number(target.dataset.generation || 0) + 1);
    target.dataset.generation = generation; target.className = 'integration-probe-result';
    button.disabled = true; button.setAttribute('aria-busy', 'true'); target.textContent = '正在测试，最多约 35 秒…';
    try {
      const body = readBody();
      if (!body.runtimeId) throw new Error('没有可用于测试的就绪 Runtime 实例。');
      const testedName = body.kind === 'mcp' ? body.server?.displayName || config.mcpServers.find(server => server.key === body.serverKey)?.displayName || body.serverKey : '联网搜索';
      const result = await api('/integrations/probe', { expectedRevision: config.revision, ...body });
      if (!target.isConnected || target.dataset.generation !== generation) return;
      const labels = { success: '测试成功', warning: '仍需检查', failure: '测试失败' };
      const stages = { initialize: 'MCP 初始化', initialized: 'MCP 初始化确认', 'tools/list': '工具发现', search: '搜索请求', runtime: 'Runtime 连接' };
      target.className = 'integration-probe-result ' + result.status;
      target.innerHTML = `<strong>${e(labels[result.status] || '测试结果')} · ${e(testedName)} · ${e(result.runtimeId)}</strong><p>${e(result.summary)}</p><small>${draft ? '表单草稿（未保存）' : '已保存配置'} · ${e(stages[result.stage] || result.stage)} · ${e(result.elapsedMs)} ms · ${dateTime(result.checkedAt)}${result.protocolVersion ? ' · 协议 ' + e(result.protocolVersion) : ''}</small>${result.toolNames?.length ? `<p class="mono">${result.toolNames.map(e).join('、')}</p>` : ''}`;
    } catch (error) {
      if (target.isConnected && target.dataset.generation === generation) { target.className = 'integration-probe-result failure'; target.textContent = error.message; }
    } finally { if (button.isConnected) { button.disabled = false; button.removeAttribute('aria-busy'); } }
  }
  function readSearch() { return { enabled: $('search-enabled').checked, searchProvider: $('search-provider').value, searchEndpoint: $('search-endpoint').value.trim(), searchApiKey: $('search-key').value }; }
  function readMcp() {
    let operationCapabilities;
    try { operationCapabilities = JSON.parse($('mcp-operationCapabilities').value || '[]'); }
    catch { throw new Error('能力声明必须是有效的 JSON 数组。'); }
    if (!Array.isArray(operationCapabilities)) throw new Error('能力声明必须是 JSON 数组。');
    return { transport: 'http', protocolVersion: $('mcp-protocol-version').value || null, timeoutMs: $('mcp-timeout').value === '' ? null : Number($('mcp-timeout').value),
      aliases: $('mcp-aliases').value.split(/\r?\n/).map(value => value.trim()).filter(Boolean), operationCapabilities, key: $('mcp-key').value,
      displayName: $('mcp-name').value.trim(), url: $('mcp-url').value.trim(), enabled: $('mcp-enabled').checked, authKind: $('mcp-auth').value, trust: $('mcp-trust').value, requestHeaders: readRequestHeaders($('action-form')),
      ...(['api_key_header', 'query_parameter'].includes($('mcp-auth').value) ? { authName: $('mcp-auth-name').value.trim() } : {}), secret: $('mcp-secret').value };
  }
  function draw() {
    if (pageKey === 'mcp') {
      $('integrations-content').innerHTML = card('MCP 服务目录', `统一登记服务，再到 Agent 详情勾选需要的 MCP · 配置 v${config.revision}`, `${note}<div class="integration-probe-section" id="mcp-probe-controls">${runtimePicker("integration-probe-runtime")}<div id="integration-probe-result" class="integration-probe-result" role="status" aria-live="polite"></div></div>${!config.mcpConfigured ? '<p class="note">尚未启用统一 MCP 目录，实例沿用部署文件。首次保存后，实例只加载目录中为该 Agent 勾选的 MCP。</p>' : ''}${table(['服务名称', '端点', '认证', '状态', '操作'], config.mcpServers.length ? config.mcpServers.map(server => `<tr><td><strong>${e(server.displayName)}</strong><small>${e(server.key)}</small>${server.aliases?.length ? `<small>别名：${e(server.aliases.join("、"))}</small>` : ""}${server.operationCapabilities?.length ? `<small>${server.operationCapabilities.length} 项操作声明</small>` : ""}</td><td><span class="resource-id">${e(server.url)}</span></td><td>${e(authLabels[server.authKind])}<small>${server.credentialConfigured ? 'Key 已配置' : '无需 Key'}</small></td><td>${badge(server.enabled ? '启用' : '停用', server.enabled ? 'green' : 'neutral')}</td><td class="actions"><button class="link-button" data-test-mcp="${e(server.key)}" ${probeDisabled()}>测试连接</button><button class="link-button" data-edit-mcp="${e(server.key)}">编辑</button><button class="link-button text-danger" data-remove-mcp="${e(server.key)}">删除</button></td></tr>`).join('') : '<tr><td colspan="5">尚未登记 MCP 服务</td></tr>')}`, '<button class="primary" id="add-mcp">登记 MCP</button>');
      bindProbeScope($('mcp-probe-controls'), 'integration-probe-result');
      $('integrations-content').querySelectorAll('[data-test-mcp]').forEach(button => button.onclick = () => void testProbe(() => ({ kind: 'mcp', runtimeId: $('integration-probe-runtime').value, serverKey: button.dataset.testMcp }), button, 'integration-probe-result', false));
      $('add-mcp').onclick = () => edit();
      $('integrations-content').querySelectorAll('[data-edit-mcp]').forEach(button => button.onclick = () => edit(config.mcpServers.find(server => server.key === button.dataset.editMcp)));
      $('integrations-content').querySelectorAll('[data-remove-mcp]').forEach(button => button.onclick = () => void confirm({ title: '删除 MCP', description: '删除后，该服务的后续调用将被拒绝。Agent 中的已有选择仍可取消。', label: '确认删除', danger: true, action: () => save({ mcpServers: config.mcpServers.filter(server => server.key !== button.dataset.removeMcp).map(writableServer) }) }));
      return;
    }
    const search = config.webSearch ?? { enabled: false, searchProvider: 'bocha', searchEndpoint: 'https://api.bochaai.com/v1/web-search' };
    $('integrations-content').innerHTML = card('联网搜索', `统一配置所有 Agent 的搜索服务 · 配置 v${config.revision}`, `<form id="search-form" class="evaluation-form">${note}${!config.webSearch ? '<p class="note">尚未保存统一搜索配置，实例沿用部署环境变量。</p>' : ''}
      <label class="integration-toggle"><input id="search-enabled" type="checkbox" ${search.enabled ? 'checked' : ''}>启用联网搜索</label>
      <label>服务协议<select id="search-provider"><option value="bocha">博查 API</option><option value="baidu">通用搜索 API / 百度</option><option value="bing">通用搜索 API / Bing</option></select></label>
      <label>搜索端点<input id="search-endpoint" type="url" value="${e(search.searchEndpoint ?? '')}" placeholder="https://api.bochaai.com/v1/web-search" maxlength="4096"><small>API 端点使用 POST JSON 和 Bearer Key。百度 / Bing 留空时使用内置网页搜索。</small></label>
      <label>API Key<input id="search-key" type="password" autocomplete="new-password" maxlength="4096" placeholder="${search.credentialConfigured ? '已配置，留空保留原 Key' : '填写 API Key'}"><small>Key 加密保存，更改协议或端点后须重新填写。</small></label>
      <fieldset class="integration-probe-section"><legend>连接测试</legend>${runtimePicker('search-probe-runtime')}<label>测试搜索词<input id="search-probe-query" value="AgentLoop" maxlength="512"></label><p class="muted small">发送一条实际搜索请求。测试不会保存配置或启用服务。</p><button type="button" id="test-search" ${probeDisabled()}>测试搜索</button><div id="search-probe-result" class="integration-probe-result" role="status" aria-live="polite"></div></fieldset>
      <p id="search-error" class="dialog-error" role="alert"></p><button class="primary" type="submit">保存搜索配置</button></form>`);
    $('search-provider').value = search.searchProvider;
    bindProbeScope($('search-form'), 'search-probe-result');
    $('test-search').onclick = () => void testProbe(() => ({ kind: 'search', runtimeId: $('search-probe-runtime').value, webSearch: readSearch(), query: $('search-probe-query').value }), $('test-search'), 'search-probe-result', true);
    $('search-form').onsubmit = event => { event.preventDefault(); void perform(() => save({ webSearch: readSearch() }), event.submitter, 'search-error'); };
  }
  function writableServer({ credentialConfigured, ...server }) { return server; }
  function edit(server) {
    const current = server ?? { key: '', displayName: '', url: '', enabled: true, authKind: 'none', trust: 'untrusted' };
    openForm({ title: server ? '编辑 MCP' : '登记 MCP', description: '登记 HTTP MCP 服务。高德 MCP 可使用查询参数认证，将参数名设为 key，并填写高德 Key。端点不要包含 Key。', fields: `<label>服务标识<input id="mcp-key" required maxlength="80" pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*" value="${e(current.key)}" ${server ? 'readonly' : ''} placeholder="amap-maps"></label>
      <label>服务名称<input id="mcp-name" required maxlength="160" value="${e(current.displayName)}" placeholder="高德地图"></label>
      <label>MCP 端点<input id="mcp-url" type="url" required maxlength="4096" value="${e(current.url)}" placeholder="https://…/mcp"></label>
      <label>协议版本<select id="mcp-protocol-version"><option value="">自动协商（默认请求 2025-06-18）</option>${(config.mcpProtocolVersions ?? ['2025-11-25', '2025-06-18', '2025-03-26']).map(version => `<option value="${e(version)}" ${current.protocolVersion === version ? 'selected' : ''}>优先请求 ${e(version)}</option>`).join('')}</select><small>按服务端返回的受支持版本建立会话；不支持的版本会明确报错。</small></label>
      <label>请求超时（毫秒）<input id="mcp-timeout" type="number" min="1" max="3600000" step="1" value="${e(current.timeoutMs ?? '')}" placeholder="默认 30000"><small>覆盖握手、工具发现和调用；留空使用默认值。</small></label>
      <label>别名<textarea id="mcp-aliases" rows="4" maxlength="22000" placeholder="每行一个别名">${e((current.aliases ?? []).join('\n'))}</textarea><small>每行一个，供 Agent 匹配用户提到的 MCP 名称。</small></label>
      <label>操作能力声明（JSON 数组）<textarea id="mcp-operationCapabilities" rows="9" maxlength="200000" spellcheck="false">${e(JSON.stringify(current.operationCapabilities ?? [], null, 2))}</textarea><small>每项填写工具发现返回的 toolName 和 capabilities 数组；能力项包含 id、category，可填写 label、description、producesEvidenceKinds、sourceKinds。填写 [] 清空声明。</small></label>
      ${requestHeadersFields}<label>认证方式<select id="mcp-auth">${Object.entries(authLabels).map(([value, label]) => `<option value="${value}" ${current.authKind === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label id="mcp-auth-name-row">请求头 / 参数名<input id="mcp-auth-name" maxlength="100" value="${e(current.authName ?? '')}" placeholder="key 或 X-API-Key"></label>
      <label id="mcp-secret-row">Key / Token<input id="mcp-secret" type="password" autocomplete="new-password" maxlength="4096" placeholder="${current.credentialConfigured ? '已配置，留空保留' : '填写凭据'}"><small>更改端点或认证方式后须重新填写。</small></label>
      <label>工具信任<select id="mcp-trust"><option value="untrusted" ${current.trust === 'untrusted' ? 'selected' : ''}>未信任</option><option value="trusted" ${current.trust === 'trusted' ? 'selected' : ''}>信任服务声明的只读工具</option></select></label>
      <label class="integration-toggle"><input id="mcp-enabled" type="checkbox" ${current.enabled ? 'checked' : ''}>启用服务</label><fieldset class="integration-probe-section"><legend>连接测试</legend>${runtimePicker('mcp-probe-runtime')}<p class="muted small">使用当前表单进行握手和工具发现，不保存配置、不执行业务工具。</p><button type="button" id="test-mcp-draft" ${probeDisabled()}>测试连接</button><div id="mcp-probe-result" class="integration-probe-result" role="status" aria-live="polite"></div></fieldset>`,
      action: () => {
        const next = readMcp();
        return save({ mcpServers: server ? config.mcpServers.map(value => value.key === server.key ? next : writableServer(value)) : [...config.mcpServers.map(writableServer), next] });
      } });
    bindRequestHeaders($('action-form'), current.requestHeaders);
    const sync = () => { $('mcp-auth-name-row').hidden = !['api_key_header', 'query_parameter'].includes($('mcp-auth').value); $('mcp-secret-row').hidden = $('mcp-auth').value === 'none'; };
    $('mcp-auth').onchange = sync; sync();
    bindProbeScope($('action-form'), 'mcp-probe-result');
    $('test-mcp-draft').onclick = () => void testProbe(() => ({ kind: 'mcp', runtimeId: $('mcp-probe-runtime').value, server: readMcp() }), $('test-mcp-draft'), 'mcp-probe-result', true);
  }
  async function load() { config = await api('/integrations'); draw(); }
  return { view, load };
}
