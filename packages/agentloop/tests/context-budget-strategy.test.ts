import assert from "node:assert/strict";
import test from "node:test";
import { ContextAssembler, type ContextPolicy } from "../src/runtime/context-assembler.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";

test("context policy preserves explicit budget strategies and defaults existing callers to legacy", async () => {
  for (const strategy of [undefined, "legacy", "headroom-v1"] as const) {
    const events: RuntimeEvent[] = [];
    const policy: ContextPolicy | undefined = strategy === undefined ? undefined : { budgetStrategy: strategy };
    const assembler = new ContextAssembler({
      runId: `budget-${strategy ?? "default"}`,
      systemPrompt: "Keep the current task.",
      runtimeContext: { phase: "execution", content: "Runtime state." },
      model: {
        limits: { contextWindowTokens: 32_000, maxOutputTokens: 2_048 },
        complete: async () => { throw new Error("This bounded input requires no compaction."); },
      },
      policy,
      emit: async event => { events.push(event); },
    });
    const messages = [{ role: "user" as const, content: "Read the current source." }];
    const assembly = await assembler.assemble(messages, []);
    assert.deepEqual(assembly.messages, messages);
    const assembled = events.find(event => event.type === "context.assembled");
    assert.ok(assembled);
    const admission = assembler.createReadAdmission();
    if (strategy === "headroom-v1") {
      assert.equal((assembled.data.budget as { strategy: string }).strategy, strategy);
      assert.ok(admission);
      const capacity = admission.take(Number.MAX_SAFE_INTEGER);
      assert.ok(capacity > 0 && capacity < assembly.usableInputTokens);
      assert.equal(admission.take(1), 0, "readers share one bounded capacity");
    } else {
      assert.equal(assembled.data.budget, undefined);
      assert.equal(admission, undefined, "existing callers keep legacy read admission");
    }
  }
});
