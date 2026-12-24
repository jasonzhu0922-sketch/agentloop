type Invocation = { tools: readonly { name: string; inputSchema: Readonly<Record<string, unknown>> }[] };

/** Build the current model proposal from a fixture's formal task semantics.
 * Producers opt in explicitly; raw malformed-protocol tests do not use it. */
export function conversationDecisionArguments(request: Invocation, semantic: Record<string, any>): Record<string, any> {
  const first = request.tools.find(tool => tool.name === "submit_first_decision");
  if (!first) return semantic;
  if (Object.hasOwn(semantic, "output") || Object.hasOwn(semantic, "subject") || Object.hasOwn(semantic, "question")) return semantic;
  const { mode, relation, inputs, effectiveGoal, memoryAction, ...proposal } = semantic;
  const schema = first.inputSchema as { properties?: Record<string, unknown>; oneOf?: { title: string; properties: Record<string, unknown> }[] };
  const properties = { ...schema.properties, ...schema.oneOf?.find(b => b.title === "work")?.properties };
  if (Object.hasOwn(properties, "mode") && mode !== undefined) proposal.mode = mode;
  if (Object.hasOwn(properties, "effectiveGoal")) proposal.effectiveGoal = effectiveGoal;
  for (const key of ["skillIds", "capabilityIds"]) {
    if (Object.hasOwn(properties, key) && !Object.hasOwn(proposal, key)) proposal[key] = [];
    else if (!Object.hasOwn(properties, key) && Array.isArray(proposal[key]) && !proposal[key].length) delete proposal[key];
  }
  if (Array.isArray(proposal.memoryIntents)) proposal.memoryIntents = proposal.memoryIntents.map(({ schema, canonicalKey, ...choice }) => choice);
  return proposal;
}

export function conversationDecisionResponse<T extends { toolCalls: readonly { name: string; arguments: unknown }[] }>(request: Invocation, response: T) {
  return { ...response, toolCalls: response.toolCalls.map(call => call.name === "submit_first_decision"
    ? { ...call, arguments: conversationDecisionArguments(request, call.arguments as Record<string, any>) } : call) };
}
