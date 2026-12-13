import { contextValueSource } from "./context-presentation.ts";
import type { ContextProjectionNeed } from "./context-projection.ts";

/** A phase declares requirements from its formal inputs before considering
 * rendered carriers. Selected-view versions hash exact structured values;
 * scope retains the real owner revision/Run/Step supplied by the phase. */
export interface StageContextRequirement {
  readonly key: string;
  readonly sourceId: string;
  readonly value: unknown;
  /** Only the phase owner can declare an absent input inapplicable. */
  readonly optional?: boolean;
}

/** Does not infer need from the supplied view. Missing/stale candidates cannot
 * erase the requirement. This local witness is neither complete business
 * dependency coverage nor a grant; later requests independently declare need. */
export function prepareStageContextRequirements(input: {
  readonly scope: unknown;
  readonly required: readonly StageContextRequirement[];
  readonly supplied: Readonly<Record<string, unknown>>;
}) {
  const needs: ContextProjectionNeed[] = [], sources: ContextProjectionNeed[] = [];
  for (const item of input.required) {
    if (item.value === undefined) {
      if (!item.optional) needs.push({ id: item.sourceId, sourceId: item.sourceId, version: "unknown",
        scope: JSON.stringify(input.scope), precision: "exact", kind: "selected_context", selection: "selected_view",
        unresolved: "required_input_unavailable" });
      continue;
    }
    needs.push(contextValueSource(item.sourceId, item.value, input.scope));
    if (Object.hasOwn(input.supplied, item.key) && input.supplied[item.key] !== undefined) {
      sources.push(contextValueSource(item.sourceId, input.supplied[item.key], input.scope));
    }
  }
  return { needs, sources };
}
