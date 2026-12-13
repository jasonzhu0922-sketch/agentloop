import { canonicalRunStateRef, acceptedCanonicalDelivery } from "../runtime/canonical-run-state.ts";
import { buildUserAuthorityContext } from "../runtime/user-authority.ts";
import { projectTaskProfileForPrompt, type TaskProfile } from "../runtime/dynamic-prompt.ts";
import type { TaskSpec } from "./contracts.ts";

/** A typed view, not a second writable source of task facts. Persistence and
 * Admission always use TaskSpec.canonicalState, not this model projection. */
export function planningCanonicalView(task: TaskSpec) {
  const state = task.canonicalState, understanding = state.intent.understanding;
  return { ...canonicalRunStateRef(state), phase: state.phase, admissionPolicy: task.planAdmissionPolicy ?? "strict-v1", planningState: state.planningState,
    intent: { id: state.intent.id, revision: state.intent.revision,
      understanding: { operation: understanding.operation, analysisScope: understanding.analysisScope,
        subject: understanding.subject, evidence: understanding.evidence, deliverable: understanding.deliverable,
        format: understanding.format, workflow: understanding.workflow, constraints: understanding.constraints },
      turnResolution: state.intent.turnResolution, requiredToolSourceIds: state.intent.requiredToolSourceIds,
    },
    targets: Object.fromEntries(Object.entries(state.targets).map(([id, target]) => {
      const accepted = acceptedCanonicalDelivery(target);
      return [id, { ...target, claims: accepted === undefined ? [] : [accepted] }];
    })),
    steps: Object.fromEntries(Object.entries(state.steps).filter(([, step]) => step.status !== "retired")),
    gaps: state.gaps.filter(gap => gap.status === "open"),
  };
}

export function planningUserAuthority(task: TaskSpec) {
  const { instruction: _instruction, ...authority } = task.userAuthority ?? buildUserAuthorityContext({
    userInput: task.canonicalState.intent.userInput, intent: task.canonicalState.intent,
  });
  return authority;
}

/** Detailed operation rules live once in the decision view. The fixed system
 * explains the authority of this projection; execution-phase rules stay out. */
export function planningProfileView(profile: TaskProfile) {
  return { ...projectTaskProfileForPrompt(profile), operations: profile.operations.map(({ id, name, description, topLevelPrompt, planningRules, successEvidence }) => ({
    id, name, description, topLevelPrompt, planningRules, successEvidence,
  })) };
}
