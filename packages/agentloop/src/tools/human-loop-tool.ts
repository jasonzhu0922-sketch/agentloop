import { humanLoopInputSchema, parseHumanLoopToolInput, type HumanLoopRequirement } from "../shared/human-loop-input.ts";
export { parseHumanLoopToolInput } from "../shared/human-loop-input.ts";
import type { RuntimeTool } from "./tool-registry.ts";

export const HUMAN_LOOP_TOOL_NAME = "request_human_loop";

export function createHumanLoopTool(): RuntimeTool<HumanLoopRequirement> {
  return {
    name: HUMAN_LOOP_TOOL_NAME,
    scopeRole: "input",
    effect: "write",
    description: "Pause the Run for required user input, selection, confirmation or approval. Use this structured control instead of a prose question.",
    executionMode: "exclusive",
    replaySafe: true,
    inputSchema: structuredClone(humanLoopInputSchema),
    parse(input): HumanLoopRequirement {
      return parseHumanLoopToolInput(input);
    },
    async execute(_context, input) { return { schema: "agentloop.humanLoopRequirement/v1", humanLoopRequirement: input }; },
  };
}
