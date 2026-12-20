/**
 * Keep the complete non-null schema in its own branch. Some strict tool
 * compilers accept primitive type arrays but reject object/array type arrays.
 * Construct this at the definition site rather than rewriting arbitrary tool
 * schemas, whose references and annotation values must keep their meaning.
 */
export function nullableJsonSchema<const Schema extends Readonly<Record<string, unknown>>>(schema: Schema) {
  return { anyOf: [schema, { type: "null" }] } as const;
}

/** Native tool argument objects share one structural contract. Keep field
 * semantics and constraints at their owning producer; never rewrite an MCP
 * schema, infer defaults or silently enable provider strict mode here. */
export function objectJsonSchema(required: readonly string[], properties: Record<string, unknown>): Record<string, unknown> {
  return { type: "object", additionalProperties: false, required, properties };
}
