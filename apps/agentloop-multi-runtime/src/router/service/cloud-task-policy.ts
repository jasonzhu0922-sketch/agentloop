/** Multi Runtime accepts cloud execution only. Device work belongs to Desktop. */
export function assertCloudTask(input: unknown): void {
  if (input === null || typeof input !== "object") throw new TypeError("task must be an object");
  const value = input as Record<string, unknown>;
  const target = value.executionTarget as { kind?: unknown } | undefined;
  const policy = value.dataPolicy as { mode?: unknown } | undefined;
  if ((target !== undefined && target?.kind !== "cloud_pool") || (policy !== undefined && policy?.mode !== "cloud")) {
    throw Object.assign(new Error("desktop_execution_required: Multi Runtime accepts cloud tasks only; use Desktop for device execution"), { statusCode: 409 });
  }
  for (const key of ["visibleDirectories", "localDirectoryScopeIds", "localUploadedSourceIds", "messageAttachments", "connectorConnectionIds"]) {
    if (Object.hasOwn(value, key)) throw new TypeError(`${key} is not accepted by the cloud multi-runtime application`);
  }
  if (typeof value.requestedModelKey === "string" && value.requestedModelKey.startsWith("local:")) {
    throw Object.assign(new Error("desktop_execution_required: device-local models require Desktop"), { statusCode: 409 });
  }
}
