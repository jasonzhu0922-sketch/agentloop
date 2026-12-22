import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createWebServer } from '../../web/server.mjs';

// Exercise the production templates and DOM reconciliation without creating a
// real Run or mutating an existing account. The Web server serves real assets.
const app = await readFile(new URL('../../web/user/app.js', import.meta.url), 'utf8');
const part = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const fixture = `
import { renderProcess, revealPlan } from './packages/agentloop-conversation-ui/process.js';
import { renderHumanLoop as renderInlineHumanLoop, bindHumanLoop } from './packages/agentloop-conversation-ui/human-loop.js';
import { liveProgressForEvent } from './apps/agentloop-multi-runtime/web/user/projections/assistant-event-projection.js';
import { assistantMessagePresentation, completedArtifactSummary, terminalAwarePlanStepStatus } from './apps/agentloop-multi-runtime/web/user/presentation/assistant-message-presentation.js';
import { fallbackToolLabel } from './apps/agentloop-multi-runtime/web/user/presentation/tool-label.js';
import { isExecutionLogArtifact, isFinalDeliveryArtifact, artifactVerificationLabel } from './apps/agentloop-multi-runtime/web/user/presentation/artifact-display.js';
import { isNearBottom, nextScrollTop } from './apps/agentloop-multi-runtime/web/user/ui/scroll-follow.js';
import { hasSelectedTextWithin } from './apps/agentloop-multi-runtime/web/user/ui/message-selection.js';
import { renderMarkdown } from './packages/agentloop-artifact-preview/src/index.ts';
const $ = id => document.getElementById(id);
let renderedConversationId;
const availableModels = [];
const conversation = {id:'qa',messages:[]};
const activeConversation = () => conversation;
const executionProvenanceParts = () => [{kind:'runtime', label:'QA Runtime'}];
const hydrateCommandEvidence = async () => {};
const requestLiveAssistantUpdate = () => render();
const previewArtifact = () => { globalThis.previewCalls++; };
const downloadArtifact = () => {};
const startFromCheckpoint = () => {};
const renderResolvedHumanLoops = () => '';
globalThis.previewCalls = 0;
let requests=0, release;
const submitHumanLoop = async () => { requests++; await new Promise(resolve => release=resolve); throw new Error('QA offline'); };
${part('function captureAssistantUi(', '\nasync function deleteConversation')}
${part('function selectedAssistantMessage(', '\nfunction conversationTurnLabel')}
${part('function renderMessage(', '\nasync function copyConversationMessage')}
${part('function renderHumanLoop(message)', '\nfunction renderResolvedHumanLoops')}
${part('function renderRecovery(', '\nasync function startFromCheckpoint')}
${part('function projectPlanStatuses(', '\nfunction renderPendingAttachments')}
${part('function renderAttachmentChip(', '\nfunction renderArtifacts')}
${part('function planStepLabel(', '\nasync function call(')}
function render() { syncConversationMessages(conversation,conversation.messages); renderedConversationId=conversation.id; }
globalThis.qa={ conversation, render, requests:()=>requests, fail:()=>release?.() };
`;
const outputDir = resolve(process.argv[2] || '/tmp/agentloop-conversation-flow-qa');
await mkdir(outputDir, { recursive: true });
const bundle = await build({ stdin: { contents: fixture, resolveDir: root, loader: 'js' }, bundle: true, format: 'iife', platform: 'browser', write: false });
const server = createWebServer();
let browser;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const name of ['process.js', 'human-loop.js', 'conversation.css']) {
    const response = await fetch(`${base}/packages/agentloop-conversation-ui/${name}`);
    assert.equal(response.status, 200, name);
    assert.equal(await response.text(), await readFile(new URL(`../../../../packages/agentloop-conversation-ui/${name}`, import.meta.url), 'utf8'));
  }
  browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/__conversation-qa', route => route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html><head><link rel="stylesheet" href="/shared/styles/styles.css"><link rel="stylesheet" href="/shared/styles/runtime-overrides.css"><link rel="stylesheet" href="/artifact-markdown.css"><link rel="stylesheet" href="/packages/agentloop-conversation-ui/conversation.css"></head><body><main id="conversation-scroll"><div id="messages" class="messages"></div></main></body></html>` }));
  await page.goto(`${base}/__conversation-qa`);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    qa.conversation.messages = [{ id: 'tool-preview', role: 'assistant', status: 'running', text: '', createdAt: 1, plan: [], events: [
      { seq: 1, type: 'assistant.committed', data: { content: '我先用高德路径规划获取实际道路数据，同时补充备选线路信息。\n\n' } },
      { seq: 2, type: 'assistant.tool_call.committed', data: { toolCallId: 'route', name: 'amap_route_planning', arguments: { origin: '上海', _agentloopContext: { decision: { purpose: '获取实际道路数据以比较候选路线', progress: 'private-progress', remaining: 'private-remaining' } } } } },
      { seq: 3, type: 'tool.planned', data: { toolCallId: 'route', toolName: 'amap_route_planning', arguments: { origin: '上海' } } },
      { seq: 4, type: 'tool.dispatched', data: { toolCallId: 'route', toolName: 'amap_route_planning' } },
    ] }];
    qa.render();
  });
  const toolSummary = page.locator('[data-tool-group="2"] > summary');
  assert.equal(await page.locator('[data-tool-group="2"]').evaluate(node => node.open), false);
  assert.match(await toolSummary.textContent(), /执行中.*获取实际道路数据以比较候选路线.*工具调用 · 1 次/);
  assert.doesNotMatch(await page.locator('.execution-process').textContent(), /private-progress|private-remaining|_agentloopContext/);
  await page.screenshot({ path: resolve(outputDir, 'tool-purpose-running.png'), fullPage: true });
  assert.equal(await toolSummary.locator('.process-tool-activity-dot').evaluate(node => getComputedStyle(node).animationName), 'tool-activity-pulse');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await toolSummary.locator('.process-tool-activity-dot').evaluate(node => getComputedStyle(node).animationName), 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    qa.conversation.messages[0].events.push(
      { seq: 5, type: 'tool.completed', data: { toolCallId: 'route' } },
      { seq: 6, type: 'assistant.tool_call.committed', data: { toolCallId: 'search', name: 'web_search_alternative_routes_with_traffic_conditions_and_estimated_travel_time', arguments: { query: 'route', _agentloopContext: { decision: { purpose: '补充候选线路的交通状况和预计时间，比较沿途条件并核对各条路线是否适合本次行程，保留需要进一步确认的信息' } } } } },
      { seq: 7, type: 'tool.dispatched', data: { toolCallId: 'search' } },
    );
    qa.render();
  });
  assert.match(await toolSummary.textContent(), /执行中.*补充候选线路的交通状况和预计时间.*工具调用 · 2 次/);
  assert.doesNotMatch(await toolSummary.textContent(), /获取实际道路数据/);
  assert.equal(await page.locator('[data-tool-group="2"]').evaluate(node => node.open), false);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 960 });
    const spacing = await page.locator('.execution-process').evaluate(node => {
      const text = node.querySelector('.process-text');
      const tool = node.querySelector('.process-tool-group');
      return { gap: tool.getBoundingClientRect().top - text.getBoundingClientRect().bottom };
    });
    assert.equal(await page.locator('.process-text br').count(), 0, `no trailing blank lines at ${width}`);
    assert.ok(spacing.gap >= 0 && spacing.gap <= 16, `normal text-to-tool gap at ${width}: ${spacing.gap}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `live tool overflow at ${width}`);
    assert.equal(await toolSummary.locator('.process-tool-count').isVisible(), true);
    const bounds = await toolSummary.locator('.process-tool-activity-name').boundingBox();
    assert.ok(bounds.width > 30 && bounds.x + bounds.width <= width, `tool name stays visible at ${width}`);
    await page.screenshot({ path: resolve(outputDir, `tool-activity-${width}.png`), fullPage: true });
  }
  await toolSummary.click();
  await page.evaluate(() => {
    qa.conversation.messages[0].events.push({ seq: 8, type: 'tool.completed', data: { toolCallId: 'search', isError: true } });
    qa.render();
  });
  assert.match(await toolSummary.textContent(), /失败.*补充候选线路的交通状况和预计时间/);
  assert.equal(await toolSummary.locator('.process-tool-activity').evaluate(node => getComputedStyle(node).color), 'rgb(144, 96, 0)');
  assert.equal(await toolSummary.locator('.process-tool-count').evaluate(node => getComputedStyle(node).color), 'rgb(144, 96, 0)');
  assert.equal(await toolSummary.locator('.process-tool-activity-dot').evaluate(node => getComputedStyle(node).animationName), 'none');
  assert.equal(await page.locator('[data-tool-group="2"]').evaluate(node => node.open), true);
  await page.locator('[data-tool-call="route"] > summary').click();
  assert.match(await page.locator('[data-tool-call="route"] .process-tool-detail').textContent(), /调用目的.*获取实际道路数据.*工具.*amap_route_planning/);
  assert.doesNotMatch(await page.locator('[data-tool-call="route"] .process-tool-detail').textContent(), /_agentloopContext|private-progress|private-remaining/);
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.evaluate(() => {
    const events = [];
    const add = (type, data) => events.push({ seq: events.length + 1, type, data });
    function call(name, args, purpose) {
      const id = 'pdf-' + events.length;
      if (purpose) add('assistant.committed', { toolCalls: [{ id, name, arguments: { ...args, _agentloopContext: { decision: { purpose } } } }] });
      add('tool.planned', { toolCallId: id, toolName: name, arguments: args });
      add('tool.completed', { toolCallId: id, result: args.command ? { exitCode: 0 } : {} });
    }
    call('load_skill', { name: 'pdf' });
    call('materialize_source_file', {});
    call('computer_run_command', { command: 'python3', args: ['inspect.py'] }, '读取 PDF 页数和章节起始页');
    call('computer_run_command', { command: 'python3', args: ['split.py'] }, '按章节拆分 PDF，保留原始排版');
    for (const part of ['一', '二', '三']) call('verify_artifact_acceptance', { artifactPath: 'out/第' + part + '部分.pdf' });
    qa.conversation.messages = [{ id: 'pdf-preview', role: 'assistant', status: 'completed', processOpen: true, createdAt: 1, plan: [], events, text: '已拆分为三份 PDF。' }];
    qa.render();
  });
  const pdf = page.locator('[data-tool-group="1"]');
  await pdf.locator('> summary').click();
  assert.equal(await pdf.locator('[data-tool-call]').count(), 7);
  assert.match(await pdf.locator('> summary').textContent(), /已完成.*检查交付文件 第三部分.pdf.*工具调用 · 7 次/);
  assert.match(await pdf.locator('.process-tool-title').nth(3).textContent(), /按章节拆分 PDF/);
  for (const [theme, width] of [['light', 390], ['dark', 900], ['light', 900]]) {
    await page.setViewportSize({ width, height: 960 });
    await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
    assert.equal(await pdf.evaluate(node => node.scrollWidth > node.clientWidth), false);
    await pdf.screenshot({ path: resolve(outputDir, `pdf-${theme}-${width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.evaluate(() => {
    const e=(seq,type,data={})=>({seq,type,data,createdAt:seq});
    qa.conversation.messages=[{id:'user',role:'user',text:'对齐 Desktop 的对话流',createdAt:1},
      {id:'history',role:'assistant',status:'completed',text:'这是已经完成的历史回答。',createdAt:1,completedAt:2000,events:[],plan:[]},
      {id:'live',role:'assistant',status:'running',text:'检查中',createdAt:2001,events:[e(1,'assistant.committed',{content:'先检查资料'}),e(2,'tool.planned',{toolCallId:'call',toolName:'computer_run_command',arguments:{command:'python3',args:['report.py']}}),e(3,'tool.completed',{toolCallId:'call',result:JSON.stringify({exitCode:0,stdout:'<script>escaped</script>\n完整输出'})})],plan:[]}];
    qa.render(); globalThis.historyNode=document.querySelector('[data-assistant-message="history"]');
  });
  await page.locator('[data-tool-group]').click();
  const group = page.locator('[data-tool-group] .process-tool-activity');
  const row = page.locator('[data-tool-call] > summary');
  assert.match(await group.textContent(), /已完成.*运行 Python 程序/);
  assert.match(await row.textContent(), /运行 Python 程序.*已完成 · 退出码 0/);
  assert.doesNotMatch(await row.textContent(), /report.py|computer_run_command/);
  for (const [theme, success] of [['dark', 'rgb(114, 216, 148)'], ['light', 'rgb(24, 117, 61)']]) {
    await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
    assert.equal(await group.evaluate(node => getComputedStyle(node).color), success);
    assert.equal(await row.locator('.process-tool-status').evaluate(node => getComputedStyle(node).color), success);
    await page.locator('[data-tool-group]').screenshot({ path: resolve(outputDir, `tool-completed-${theme}.png`) });
  }
  await page.locator('[data-tool-call] summary').click();
  await page.evaluate(() => { qa.conversation.messages[2].events.push({seq:4,type:'assistant.committed',data:{content:'继续检查'}}); qa.render(); });
  assert.equal(await page.locator('[data-tool-call]').evaluate(node=>node.open), true);
  assert.equal(await page.evaluate(() => historyNode===document.querySelector('[data-assistant-message="history"]')), true);
  assert.equal(await page.locator('[data-tool-call]').count(), 1);
  assert.equal(await page.locator('[data-assistant-message="live"] .live-output-text').count(), 0);
  await page.locator('[data-assistant-message="history"] .live-output-text').click();
  assert.equal(await page.evaluate(()=>previewCalls), 0);
  // Selection survives a structural render and resumes on the next reconcile.
  await page.evaluate(()=>{ const range=document.createRange(); range.selectNodeContents(document.querySelector('[data-assistant-message="live"] .process-text')); window.getSelection().removeAllRanges(); window.getSelection().addRange(range); globalThis.selectedNode=document.querySelector('[data-assistant-message="live"]'); qa.conversation.messages[2].events.push({seq:5,type:'assistant.committed',data:{content:'更新后的过程'}}); qa.render(); });
  assert.equal(await page.evaluate(()=>selectedNode===document.querySelector('[data-assistant-message="live"]')),true);
  await page.evaluate(()=>{window.getSelection().removeAllRanges();qa.render();});
  await page.evaluate(()=>{qa.conversation.messages[2].humanLoop={id:'question',revision:1,status:'open',title:'补充输入',prompt:'请填写说明',rationale:'继续前需要填写',responseSchema:{type:'form',fields:[{id:'note',label:'说明',required:true,valueType:'textarea'}]}};qa.render();});
  const field=page.locator('form[data-human-loop] textarea');
  await field.fill('保留这段未提交的草稿');
  await page.evaluate(()=>{globalThis.formNode=document.querySelector('form[data-human-loop]');qa.conversation.messages[2].events.push({seq:6,type:'model.request.started',data:{phase:'execution'}});qa.render();});
  assert.equal(await field.inputValue(),'保留这段未提交的草稿');
  assert.equal(await page.evaluate(()=>formNode===document.querySelector('form[data-human-loop]')),true);
  await page.locator('form button[type="submit"]').click();
  await page.evaluate(()=>qa.render());
  assert.equal(await page.locator('form fieldset').evaluate(node=>node.disabled),true);
  assert.equal(await page.evaluate(()=>qa.requests()),1);
  await page.evaluate(()=>qa.fail());
  await page.waitForFunction(()=>document.querySelector('.human-loop-feedback').textContent.includes('QA offline'));
  assert.equal(await field.inputValue(),'保留这段未提交的草稿');
  assert.equal(await page.locator('form fieldset').evaluate(node=>node.disabled),false);
  await page.screenshot({path:resolve(outputDir,'live-desktop-flow.png'),fullPage:true});
  await page.evaluate(()=>{qa.conversation.messages[2].humanLoop.revision=2;qa.render();});
  assert.equal(await field.inputValue(),'');
  await page.evaluate(()=>{const turn=qa.conversation.messages[2];turn.status='completed';turn.processOpen=false;turn.humanLoop=undefined;turn.text='**最终回答**：对话流已统一。';turn.completedAt=125900;turn.artifacts=Array.from({length:8},(_,i)=>({id:'f'+i,name:'报告-'+i+'.html',bytes:1200,role:i>=4?'final':'process',verification:{delivery:i>=4?'committed':'uncommitted'},previewable:true}));qa.render();});
  assert.equal(await page.locator('[data-assistant-message="live"] .execution-process').isVisible(),false);
  assert.equal(await page.locator('[data-assistant-message="live"] .live-output-text strong').textContent(),'最终回答');
  assert.equal(await page.locator('[data-artifact-card]').count(),3);
  await page.locator('[data-artifacts-toggle]').click();
  assert.deepEqual(await page.locator('[data-artifact-card]').evaluateAll(cards => cards.map(card => card.dataset.artifactCard)), ['f4', 'f5', 'f6', 'f7']);
  for(const width of [1280,390]) {
    await page.setViewportSize({width,height:960});
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.waitForTimeout(100);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
    assert.equal(overflow,false,`overflow at ${width}`);
    await page.screenshot({path:resolve(outputDir,`terminal-${width}.png`),fullPage:true});
  }
  assert.deepEqual(errors,[]);
  await writeFile(resolve(outputDir,'results.json'),JSON.stringify({passed:true,checks:['served shared assets','collapsed latest tool lifecycle','running pulse and reduced motion','live long tool name at 1280 and 390 widths','no prose boundary blank lines and normal text-to-tool gap at both widths','chronological process','single tool row','native details state','history DOM identity','message click boundary','selected text','HIL draft and in-flight submit preservation','terminal folding','artifact expansion','1280 and 390 width overflow'],errors},null,2));
  console.log(`Conversation browser QA passed: ${outputDir}`);
} finally { await browser?.close(); await new Promise(resolve=>server.close(resolve)); }
