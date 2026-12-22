export type JsonSchema = Readonly<Record<string, unknown>>;

export interface ModelToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  /** Ask Providers with Structured Outputs support to enforce inputSchema while generating arguments. */
  readonly strict?: boolean;
  /** Trusted kernel routing for decision context. MCP tools use Runtime context
   * and must keep their remote business schema byte-for-byte intact. */
  readonly decisionContextTransport?: "argument" | "runtime";
}
