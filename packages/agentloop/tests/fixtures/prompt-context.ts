/** Test-model decoder for both supported prompt representations. Production
 * assembly/provenance never uses this parser to infer facts or ownership. */
export function readRuntimeContextBlock(content: string | undefined, key: "loopStepFrame" | "decisionWorkingSet" | "runtimeResultContext"): any | undefined {
  if (!content) return undefined;
  const tag = { loopStepFrame: "loop_step_frame", decisionWorkingSet: "decision_working_set", runtimeResultContext: "runtime_result_context" }[key];
  const legacy = content.match(new RegExp(`<${tag}[^>]*>\\s*([\\s\\S]*?)\\s*</${tag}>`, "u"))?.[1];
  if (legacy) return JSON.parse(legacy);
  const execution = content.match(/<execution_context[^>]*>\s*([\s\S]*?)\s*<\/execution_context>/u)?.[1];
  if (!execution) return undefined;
  const root = JSON.parse(execution);
  if (root.contextOrganization?.schema !== "agentloop.stageContextOrganization/v1") return undefined;
  const resolve = (value: any, active = new Set<string>()): any => {
    if (value?.schema === "agentloop.assessmentEvidenceReference/v1") {
      if (typeof value.ref !== "string" || !value.ref.startsWith("#/") || active.has(value.ref)) throw Error("Invalid local test reference");
      const selected = value.ref.slice(2).split("/").reduce((item: any, segment: string) => {
        const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
        if (!item || !Object.hasOwn(item, key)) throw Error("Missing local test reference");
        return item[key];
      }, root);
      return resolve(selected, new Set([...active, value.ref]));
    }
    if (Array.isArray(value)) return value.map(item => resolve(item, active));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, active)]));
    return value;
  };
  return resolve(root[key]);
}

export const readLoopStepFrame = (content: string | undefined) => readRuntimeContextBlock(content, "loopStepFrame");

/** Decode the protected exact Skill carrier used by the current Runtime. */
export function readActiveSkillBodies(content: string | undefined): string[] {
  const encoded = content?.match(/<active_skill_instructions[^>]*>\n([\s\S]*?)\n<\/active_skill_instructions>/u)?.[1];
  return encoded ? JSON.parse(encoded).map((entry: { body: string }) => entry.body) : [];
}

/** Existing mock models consume this logical evidence wrapper; both wire
 * formats carry the same exact selected calls and local-reference semantics. */
export function readDecisionWorkingSet(content: string | undefined): any | undefined {
  const state = readRuntimeContextBlock(content, "decisionWorkingSet");
  return Array.isArray(state?.currentEvidence) ? { ...state, currentEvidence: {
    instruction: state.evidenceEncodingInstruction, evidence: { toolCalls: state.currentEvidence },
  } } : state;
}
