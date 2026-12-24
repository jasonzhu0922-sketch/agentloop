import assert from 'node:assert/strict';
import { conversationDecisionArguments } from '../../../../packages/agentloop/tests/fixtures/conversation-decision.ts';
import type { HumanLoopRequirement, ModelAdapter, ModelResponse } from '@zhujun/agentloop';
import { greetingModel } from '../../../../packages/agentloop-local-runtime/tests/fixtures/models.ts';

export const selectionRequirement: HumanLoopRequirement = {
  kind: 'selection', title: '请选择如何继续', prompt: '请选择要使用的信息范围。', rationale: '不同范围会影响结果。', evidenceRefs: [],
  responseSchema: { type: 'select', minSelections: 1, maxSelections: 1, options: [{ id: 'summary', label: '使用已有摘要' }, { id: 'details', label: '补充详细内容' }] },
  resume: { mode: 'continue_step' },
};

/** Deterministic provider, real planner/tool/persistence/recovery/assessment. */
export function humanLoopModel(requirement = selectionRequirement, onResume: (context: string) => void = () => {}): ModelAdapter {
  const base = greetingModel(); let asked = false;
  const call = (name: string, args: unknown): ModelResponse => ({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: name, name, arguments: args }] });
  return { limits: base.limits, async complete(input, signal) {
    if (input.tools.some(tool => tool.name === 'submit_first_decision' || tool.name === 'resolve_conversation_turn')) {
      const response = await base.complete(input, signal);
      return { ...response, toolCalls: response.toolCalls.map(tool => ({ ...tool, arguments: conversationDecisionArguments(input, {
        ...(tool.arguments as Record<string, unknown>), mode: 'execute', effectiveGoal: '请根据用户选择回答',
        taskIntent: { fileRequests: [], operation: 'answer' },
      }) })) };
    }
    if (input.tools.some(tool => tool.name === 'submit_outcome_plan')) return call('submit_outcome_plan', {
      schema: 'agentloop.planDraft/v2', shape: 'single_leaf',
      leaves: [{ key: 'answer', objective: '根据用户选择回答', role: 'deliver', targetIds: ['answer'], execution: { kind: 'conversation' } }],
    });
    if (input.tools.some(tool => tool.name === 'submit_review')) return base.complete(input, signal);
    if (!asked) { asked = true; assert.ok(input.tools.some(tool => tool.name === 'request_human_loop')); return call('request_human_loop', requirement); }
    onResume(input.runtimeContext?.content ?? '');
    return { content: '已收到用户回答并完成原任务。', finishReason: 'stop', toolCalls: [] };
  } };
}
