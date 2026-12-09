import { escape as e, badge, dateTime, empty, mono } from './console-ui.js';
import { card, table, search } from './console-views.js';
const statuses = [['reserved', '分配中'], ['accepted', '运行中'], ['completed', '已完成'], ['failed', '失败'], ['cancelled', '已取消'], ['unknown', '未知'], ['expired', '分配过期']];
const statusName = value => statuses.find(([key]) => key === value)?.[1] || value;
const tokens = value => value === undefined ? '未知' : Number(value).toLocaleString('zh-CN');
export function usageCoverage(usage) {
  if (!usage) return '用量未上报';
  if (!usage.requestCount) return '尚无模型调用记录';
  return `${usage.reportedRequests}/${usage.requestCount} 次调用用量完整${usage.reportedRequests < usage.requestCount ? ' · 仅已知合计' : ''}`;
}
export function runRows(rows) {
  return rows.length ? rows.map(run => `<tr>
    <td>${dateTime(run.createdAt)}<small class="mono">${e(run.remoteRunId || run.assignmentId)}</small></td>
    <td>${mono(run.userId)}<small>${e(run.tenantId)} · ${e(run.agentId)}</small></td>
    <td><strong>${e(run.modelKey || '未上报')}</strong><small>请求：${e(run.requestedModelKey || '默认模型')}</small></td>
    <td>${e(run.runtimeDisplayName || run.runtimeId)}<small>${e(run.runtimeId)}</small></td>
    <td><div class="run-preview">${e(run.input)}</div><small class="run-preview">${e(run.output || run.errorMessage || (run.status === 'accepted' ? '等待最终回复' : '暂无回复'))}</small></td>
    <td>${badge(statusName(run.status), run.status === 'completed' ? 'green' : run.status === 'failed' ? 'amber' : 'blue')}</td>
    <td><strong>${tokens(run.usage?.totalTokens)}</strong><small>输入 ${tokens(run.usage?.inputTokens)} / 输出 ${tokens(run.usage?.outputTokens)}</small><small>${e(usageCoverage(run.usage))}</small></td>
    <td><button class="link-button" data-run-detail="${e(run.assignmentId)}">详情</button></td>
  </tr>`).join('') : `<tr><td colspan="8">${empty('暂无匹配的运行记录', '任务提交后会显示在这里，可刷新查看最新观测。', 'clock')}</td></tr>`;
}
export function createRunsController({ api, perform, detail }) {
  let offset = 0, hasMore = false, busy = false, generation = 0;
  const $ = id => document.getElementById(id);
  function view() {
    return card('运行记录', '云端 Router 接收的任务，含派发失败与恢复产生的子 Run；用量由 Runtime 观测上报', `
      <form id="run-filters" class="toolbar">${search('run-query', '搜索 Run、用户、租户、会话或提问')}
        <select id="run-status" aria-label="运行状态"><option value="">全部状态</option>${statuses.map(([value,label]) => `<option value="${value}">${label}</option>`).join('')}</select>
        <input id="run-runtime" aria-label="Runtime ID" placeholder="Runtime ID" maxlength="191">
        <input id="run-model" aria-label="实际模型 Key" placeholder="实际模型 Key" maxlength="254">
        <button class="primary" type="submit">查询</button></form>
      <p class="note">Token 为所有阶段的已报告调用合计，含输入中的缓存 Token；未上报显示未知，失败或中断调用可能没有用量回执。列表按开始时间倒序，刷新查看最新状态。</p>
      <p class="dialog-error" id="runs-error" role="alert"></p>
      ${table(['开始时间 / Run', '用户 / Agent', '所用模型', 'Runtime', '提问 / 回复摘要', '状态', 'Token 合计', '操作'], '<tr><td colspan="8">正在加载…</td></tr>', 'run-rows')}
      <div class="dialog-actions"><span id="run-page" class="muted"></span><button id="run-prev" type="button">上一页</button><button id="run-next" type="button">下一页</button></div>`);
  }
  async function loadPage(nextOffset = offset) {
    if (busy) return;
    busy = true;
    const current = ++generation;
    $('run-prev').disabled = $('run-next').disabled = true;
    const params = new URLSearchParams({ limit: '25', offset: String(nextOffset) });
    for (const [key,id] of [['q','run-query'], ['status','run-status'], ['runtimeId','run-runtime'], ['modelKey','run-model']]) if ($(id).value.trim()) params.set(key, $(id).value.trim());
    try {
      const result = await api('/runs?' + params);
      if (current !== generation || !$('run-rows')) return;
      offset = nextOffset; hasMore = result.hasMore;
      $('run-rows').innerHTML = runRows(result.runs);
      $('run-page').textContent = `第 ${Math.floor(offset / 25) + 1} 页 · 本页 ${result.runs.length} 条`;
    } finally { busy = false; if ($('run-prev')) { $('run-prev').disabled = offset === 0; $('run-next').disabled = !hasMore; } }
  }
  async function showDetail(id) {
    const { run, runtimeReachable } = await api('/runs/' + encodeURIComponent(id));
    const usage = run.usage;
    const metadata = [
      ['分配 ID', run.assignmentId], ['用户 / 租户', `${run.userId} / ${run.tenantId}`],
      ['会话', run.conversationId], ['Agent', run.agentId], ['请求模型', run.requestedModelKey || '默认模型'],
      ['开始时间', dateTime(run.createdAt)], ['终态时间', run.finishedAt ? dateTime(run.finishedAt) : '未记录'],
      ['最近观测', run.observedAt ? dateTime(run.observedAt) : '未记录'],
      ['数据来源', runtimeReachable ? '已向 Runtime 刷新' : '持久化记录（Runtime 未连接或尚未接收任务）'],
      ['缓存读取 Token（已包含在输入中）', tokens(usage?.cacheReadInputTokens)], ['缓存写入 Token', tokens(usage?.cacheWriteInputTokens)],
      ['缓存明细覆盖', usage ? `${usage.cacheReportedRequests}/${usage.completedRequests} 次已完成调用` : '未知'],
      ['失败调用', usage?.failedRequests], ['错误码', run.errorCode], ['错误信息', run.errorMessage],
    ];
    detail('Run 运行详情', [
      ['Run ID', run.remoteRunId], ['状态', statusName(run.status)], ['实际模型', run.modelKey || '未上报'], ['Runtime', run.runtimeId],
      ['输入 / 输出 Token', `${tokens(usage?.inputTokens)} / ${tokens(usage?.outputTokens)}`], ['合计 Token', tokens(usage?.totalTokens)],
      ['用量覆盖', usageCoverage(usage)],
    ], `<h3>提问</h3><pre class="run-text">${e(run.input)}</pre><h3>${run.status === 'completed' ? '回复' : '回复 / 阶段性说明'}</h3><pre class="run-text">${e(run.output || '尚无已记录的回复')}</pre>
      <details class="run-metadata"><summary>更多运行信息</summary><dl class="details-grid">${metadata.map(([key,value]) => `<dt>${e(key)}</dt><dd>${e(value ?? '—')}</dd>`).join('')}</dl></details>`);
  }
  async function load() {
    $('run-filters').onsubmit = event => { event.preventDefault(); void perform(() => loadPage(0), event.submitter, 'runs-error'); };
    $('run-prev').onclick = () => void perform(() => loadPage(Math.max(0, offset - 25)), undefined, 'runs-error');
    $('run-next').onclick = () => void perform(() => loadPage(offset + 25), undefined, 'runs-error');
    $('run-rows').onclick = event => { const button = event.target.closest('[data-run-detail]'); if (button) void perform(() => showDetail(button.dataset.runDetail), button, 'runs-error'); };
    await loadPage();
  }
  return { view, load };
}
