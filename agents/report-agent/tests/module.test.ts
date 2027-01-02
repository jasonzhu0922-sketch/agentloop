import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageReportAgent, reportAgentSourceRoot as source } from '../package.ts';
import { preservePlanningCandidateScope, reportPlanningExtensionContext, REPORT_RESOLVER_PLANNING_GUIDANCE } from '../src/report-planning-context.ts';

test('Report planning selects Skills without copying their internal acquisition workflow', () => {
  const context: any = reportPlanningExtensionContext([
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', description: 'Build prepay reports.', instructions: '<!-- report-agent:planning-contract:start -->INTERNAL-WORKFLOW-ONLY<!-- report-agent:planning-contract:end -->',
      agentLoop: { roles: ['primary_builder'], sourceKinds: ['api'], artifactKinds: ['document'] } },
  ] as any);
  assert.equal(context.content.directorySkillIds, undefined);
  assert.equal(context.content.workflows, undefined);
  assert.ok(!JSON.stringify(context).includes('INTERNAL-WORKFLOW-ONLY'));
  assert.ok(context.content.sharedRules.some((rule: string) => rule.includes('workflow at execution time')));
  assert.ok(context.content.sharedRules.every((rule: string) => !rule.includes('skillIds')));

  const current = [
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', version: '2' },
    { id: 'discovered:hr-report', name: 'hr-report', version: '2' },
  ] as any;
  const selected = [current[0]];
  assert.deepEqual(preservePlanningCandidateScope(current, selected).map(skill => skill.name), ['prepay-overdue-report']);
  assert.throws(() => preservePlanningCandidateScope(current.slice(1), selected), /report_planning_skill_scope_changed/u);

  assert.doesNotMatch(REPORT_RESOLVER_PLANNING_GUIDANCE, /ArtifactCount|recommendedFormat|docx|html|single_leaf/i);
  assert.doesNotMatch(JSON.stringify(context), /planSeed|Build prepay reports|single_leaf|PlanDraft/);
});

test('finance report Skill declarations use MCP for unresolved company identity', async () => {
  for (const reportName of ['prepay-overdue-report', 'banned-supplier-report']) {
    const declaration = JSON.parse(await readFile(join(source, 'skills', reportName, 'agentloop.skill.json'), 'utf8'));
    assert.deepEqual(declaration.workflow.requiredSkills, [], reportName);
    const skill = await readFile(join(source, 'skills', reportName, 'SKILL.md'), 'utf8');
    assert.match(skill, /Runtime MCP 公司\/账套目录/u, reportName);
    assert.match(skill, /MCP.{0,20}(?:未配置|不可用|调用失败)/u, reportName);
  }
});

test('Report Skills declare no platform Connectors or upstream credential configuration', async () => {
  for (const name of ['prepay-overdue-report', 'banned-supplier-report', 'enterprise-info-query', 'hr-report']) {
    const root = join(source, 'skills', name);
    assert.doesNotMatch(await readFile(join(root, 'skill.yaml'), 'utf8'), /^connectors:|connector_id:|HR_REPORT_ENV_FILE|EPLAT_CLIENT_SECRET/mu);
    assert.doesNotMatch(await readFile(join(root, 'SKILL.md'), 'utf8'), /connector\.invoke|REPORT_AGENT_ENTERPRISE_CLIENT_SECRET|声明的固定 Connector/u);
  }
});

test('report-agent package no longer includes the legacy ledger-directory Skill or executor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'report-mcp-directory-test-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const packaged = await packageReportAgent(join(root, 'package'));
  const inventory = JSON.parse(await readFile(packaged.inventoryPath, 'utf8'));
  const files = inventory.files.map((file: any) => file.path as string);
  assert.equal(packaged.skills.includes('ledger-directory'), false);
  assert.equal(files.some((file: string) => file.startsWith('skills/ledger-directory/')), false);
  assert.equal(files.includes('python/report_agent_runtime/directory.py'), false);
  assert.equal(files.includes('python/report_agent_runtime/connectors.py'), false);
  assert.equal(files.includes('python/report_agent_runtime/mcp_client.py'), true);
  assert.equal(files.includes('python/report_agent_runtime/source_inputs.py'), true);
  assert.equal(files.includes('skills/hr-report/references/org-hierarchy.json'), false);
  for (const file of files) {
    const contents = await readFile(join(root, 'package', file), 'utf8').catch(() => '');
    assert.doesNotMatch(contents, /ledger-directory|directory\/catalog|company-catalog/u, file);
  }
});
