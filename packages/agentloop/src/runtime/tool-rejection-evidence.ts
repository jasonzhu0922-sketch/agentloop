/** Prepare rejections cannot be replayed as native provider tool exchanges. */
export function toolRejectionEvidenceMessage(rejections: readonly {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason: string;
  readonly diagnostics?: Readonly<Record<string, unknown>>;
}[]): string {
  const payload = JSON.stringify({
    schema: "agentloop.runtimeToolRejection/v1", kind: "tool_rejection",
    rejections: rejections.map(({ diagnostics, ...rejection }) => ({ ...rejection, ...diagnostics })),
  }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
  return ['<runtime_evidence_record source="server" kind="tool_rejection" encoding="json">', payload,
    "</runtime_evidence_record>"].join("\n");
}
