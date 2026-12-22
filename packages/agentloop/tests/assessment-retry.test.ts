import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { AssessmentCheckpoints } from '../src/runtime/assessment-checkpoint.ts';
import type { ModelInvocation, ModelResponse } from '../src/runtime/contracts.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const output = 'The observed value is 42.';
const call = (name: string, args: unknown): ModelResponse => ({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'call', name, arguments: args }] });

for (const outcome of ["empty", "malformed", "transport_error", "old_vote"] as const) test("review never suspends publication or replays a query on reopen: " + outcome, async () => {
  const root = await mkdtemp(join(tmpdir(), 'assessment-retry-'));
  let db = new AppDatabase(join(root, 'state.sqlite'));
  let queries = 0, executionTurns = 0, assessmentTurns = 0, retry = false;
  const options = () => ({ database: db, workspaceRoot: root, skills: new SkillService(db), assessmentMode: 'advisory' as const,
    tools: [{ name: 'fixture_query', capabilities: builtinToolCapabilities("external_api_call"), effect: 'read' as const, description: 'Read the observed value', inputSchema: { type: 'object' }, executionMode: 'parallel' as const,
      replaySafe: true, parse: (v: unknown) => v, execute: async () => { queries++; return { observedValue: 42 }; } }],
    compiledPlan: () => ({ plan: async () => ({ goal: 'Read and state the observed value', selectedSkillIds: [], steps: [{
      id: 'answer', objective: 'Read and state the observed value', dependencies: [], skillIds: [], requiredCapabilities: ['external_api_call'],
      successCriteria: [{ id: 'answer', description: 'State the observed value', source: 'task' as const, verification: 'model_judged' as const }],
    }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request: ModelInvocation): Promise<ModelResponse> {
      if (request.phase !== 'assessment') {
        if (retry) throw new Error('Assessment-only retry executed a business/model turn');
        if (++executionTurns === 1) return call('fixture_query', {});
        return { content: output, finishReason: 'stop', toolCalls: [] };
      }
      assessmentTurns++;
      if (outcome === "transport_error") throw new Error("fixture provider unavailable");
      if (outcome === "old_vote") return call("submit_assessment", { approved: false });
      return call("submit_review", outcome === "empty" ? { findings: [] } : { findings: "broken" });
    } }),
  });
  try {
    let runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...options() });
    const run = await runs.execute("owner", "Read and state the observed value");
    assert.equal(run.status, "completed");
    assert.equal(run.output, output);
    const events = await runs.events("owner", run.id);
    assert.equal(events.find(e => e.type === "review.completed")?.data.outcome,
      outcome === "empty" ? "no_findings" : outcome === "transport_error" ? "unavailable" : "invalid_response");
    assert.equal(events.some(e => e.type === "candidate.rejected" || e.type === "run.repairing"), false);
    assert.ok(!await new AssessmentCheckpoints(db).pending(run.id));
    await runs.closeRunEvents(); await db.close(); retry = true;
    db = new AppDatabase(join(root, "state.sqlite")); runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...options() });
    assert.equal((await runs.get("owner", run.id)).output, output);
    await assert.rejects(runs.retryAssessment("owner", run.id), /retired/);
    assert.deepEqual([queries, executionTurns, assessmentTurns], [1, 2, 1]);
    await runs.closeRunEvents();
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});
