import { randomUUID } from "node:crypto";
import type { PlanProposal } from "../planning/contracts.ts";

/** Local graph keys never become repeated persistent Step identities. */
export function instantiateWorkGraph(proposal: PlanProposal): PlanProposal {
  const ids = new Map(proposal.steps.map(step => [step.id, `work-${randomUUID()}`]));
  return { ...proposal, steps: proposal.steps.map(step => ({ ...step, id: ids.get(step.id)!,
    dependencies: step.dependencies.map(id => ids.get(id) ?? id),
    ...(step.parentId === undefined ? {} : { parentId: ids.get(step.parentId) ?? step.parentId }),
  })) };
}
