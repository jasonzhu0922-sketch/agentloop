export const instructionQuote = { type: "string", minLength: 1, maxLength: 500,
  description: "Exact user wording including the name and the instruction selecting it. Exclude the output specification." } as const;

export const RESOLVER_METHODS_SCHEMA = {
  type: "array", maxItems: 32, default: [],
  description: "Would another implementation with the same capability violate a name the user specified? If yes, record each required identity here, even when absent from the catalog. Only this field binds names. Use [] for a function, tool category, outcome or format alone.",
  items: {
    type: "object", additionalProperties: false, required: ["kind", "reference"],
    properties: {
      instructionQuote,
      kind: { type: "string", enum: ["skill", "tool_source", "tool"],
        description: "tool_source identifies a particular provider or server the user insists on. tool identifies a named operation. skill identifies a named workflow." },
      reference: { type: "string", minLength: 1, maxLength: 200,
        description: "Copy the literal name from the current or resumed user request, accepted answer or retained requirement of the selected goal. A catalog match supplies no user wording." },
    },
  },
} as const;

export const UNGROUNDED_METHOD = "UNGROUNDED_METHOD";
export const METHOD_ROLE_CONFLICT = "METHOD_ROLE_CONFLICT";
export function isMethodDiagnostic({ code }: { code: string }) {
  return code === METHOD_ROLE_CONFLICT || code === UNGROUNDED_METHOD;
}
const method = RESOLVER_METHODS_SCHEMA.items;
/** A named obligation must be distinguishable from a method or format choice. */
export const METHOD_CONFIRMATION_SCHEMA = {
  ...method, required: [...method.required, "instructionQuote"],
} as const;
