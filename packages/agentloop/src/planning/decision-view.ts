import { canonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import { currentCanonicalContext } from "../runtime/current-canonical-context.ts";
import { buildUserAuthorityContext, projectUserAuthorityForPrompt, USER_AUTHORITY_INSTRUCTION } from "../runtime/user-authority.ts";
import { projectTaskProfileForPrompt, type TaskProfile } from "../runtime/dynamic-prompt.ts";
import type { TaskSpec } from "./contracts.ts";

/** A typed view, not a second writable source of task facts. Persistence and
 * Admission always use TaskSpec.canonicalState, not this model projection. */
export function planningCanonicalView(task: TaskSpec) {
  const state = task.canonicalState, understanding = state.intent.understanding;
  const current = currentCanonicalContext(state);
  return { ...canonicalRunStateRef(state), phase: state.phase, admissionPolicy: task.planAdmissionPolicy ?? "strict-v1", planningState: state.planningState,
    intent: { id: state.intent.id, revision: state.intent.revision,
      understanding: { operation: understanding.operation, analysisScope: understanding.analysisScope,
        subject: understanding.subject, evidence: understanding.evidence, deliverable: understanding.deliverable,
        format: understanding.format, workflow: understanding.workflow, constraints: understanding.constraints },
      turnResolution: state.intent.turnResolution, requiredToolSourceIds: state.intent.requiredToolSourceIds,
    },
    targets: current.targets,
    steps: current.steps,
    gaps: current.gaps,
  };
}

export function planningUserAuthority(task: TaskSpec) {
  const authority = task.userAuthority ?? buildUserAuthorityContext({
    userInput: task.canonicalState.intent.userInput, intent: task.canonicalState.intent,
  });
  return projectUserAuthorityForPrompt(authority, USER_AUTHORITY_INSTRUCTION, task.canonicalState.intent.userInput);
}

/** Detailed operation rules live once in the decision view. The fixed system
 * explains the authority of this projection; execution-phase rules stay out. */
export function planningProfileView(profile: TaskProfile) {
  return { ...projectTaskProfileForPrompt(profile), operations: profile.operations.map(({ id, name, description, topLevelPrompt, planningRules, successEvidence }) => ({
    id, name, description, topLevelPrompt, planningRules, successEvidence,
  })) };
}
