import { planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

export const RESOLVER_CONSTRAINTS_SCHEMA = {
  type: "array", maxItems: 16, uniqueItems: true,
  description: "Preserve explicit operating restrictions and other conditions by user clause ID. Omit to inherit. Add an issued clause or remove a superseded one from the bound goal. Runtime copies the exact text.",
  items: { type: "object", additionalProperties: false, required: ["op", "id"], properties: {
    op: { type: "string", enum: ["add", "remove"] },
    id: { type: "string", pattern: "^(u[1-9][0-9]*|(?:p-current|[pr]-goal_candidate_[1-9][0-9]*)-[1-9][0-9]*)$" },
  } },
} as const;

/** Split at sentence or line boundaries; retain internal enumeration and conditions. The model decides which exact
 * clause has authority as a constraint; segmentation adds no requirement. */
export function currentUserClauses(texts: readonly string[], prefix = "u") {
  const clauses = [...new Set(texts.flatMap(text =>
    text.split(/[\n\r。！？；!?;]+|\.(?=\s|$)/u).map(clause => clause.trim()).filter(Boolean)))];
  return clauses.map((text, i) => ({ id: prefix + (i + 1), text }));
}

export function inheritedConstraintClauses(scope: string, clauses: readonly string[] = []) {
  return clauses.map((text, index) => ({ id: "p-" + scope + "-" + (index + 1), text }));
}

/** One binding rule for first decision, conversation, accepted HIL and Steer. */
export function bindUserConstraints(edits: unknown, current: ReturnType<typeof currentUserClauses>,
  inherited: ReturnType<typeof inheritedConstraintClauses> = []): { constraints: string[]; diagnostics: PlanDiagnostic[] } {
  const diagnostics: PlanDiagnostic[] = [];
  const active = new Map(inherited.map(clause => [clause.id, clause.text]));
  const available = new Map(current.map(clause => [clause.id, clause.text]));
  const additions = new Set<string>();
  const seen = new Set<string>();
  if (edits !== undefined) {
    if (!Array.isArray(edits) || edits.length > RESOLVER_CONSTRAINTS_SCHEMA.maxItems) {
      diagnostics.push({ ...planDiagnosticAt(["userConstraints"], edits, "Use the issued clause IDs and declared add/remove operations."),
        code: "UNSUPPORTED_USER_CONSTRAINT", removable: true });
    } else for (const [index, edit] of edits.entries()) {
      const valid = edit && typeof edit === "object" && !Array.isArray(edit)
        && Object.keys(edit).length === 2 && typeof edit.id === "string" && !seen.has(edit.id);
      if (valid && edit.op === "add" && available.has(edit.id)) {
        additions.add(available.get(edit.id)!);
      } else if (valid && edit.op === "remove" && active.has(edit.id)) {
        active.delete(edit.id);
      } else {
        diagnostics.push({ ...planDiagnosticAt(["userConstraints", index], edit,
          "Add an issued clause of the current or resumed request, or remove a superseded ID from the bound goal only."),
          code: "UNSUPPORTED_USER_CONSTRAINT", removable: true });
        continue;
      }
      seen.add(edit.id);
    }
  }
  return { constraints: [...new Set([...active.values(), ...additions])], diagnostics };
}
