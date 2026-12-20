import { createHash } from "node:crypto";
import type { ConversationArtifactDirectory } from "../planning/contracts.ts";
import type { RegistrationVersion, StoredRegisteredArtifact } from "./artifact-registration.ts";

/** Group the complete registration set before history windowing. Never guess between versions. */
export function registeredDirectories(runId: string, snapshots: readonly StoredRegisteredArtifact[]) {
  const directories = new Map<string, Map<string, RegistrationVersion | null>>();
  for (const file of snapshots) {
    if (file.runId !== runId || file.registration.sourceRunId !== runId) continue;
    const segments = file.path.split("/");
    if (segments.some(s => !s || s === "." || s === ".." || s.includes("\\"))) continue;
    let path = "";
    for (const part of segments.slice(0, -1)) {
      path += part + "/";
      const files = directories.get(path) ?? new Map<string, RegistrationVersion | null>();
      directories.set(path, files);
      const prior = files.get(file.path);
      files.set(file.path, prior === null || !file.sha256 || file.registration.versionId !== file.sha256
        || (prior && prior.sha256 !== file.sha256) ? null : { path: file.path, bytes: file.bytes, sha256: file.sha256 });
    }
  }
  const groups: { reference: ConversationArtifactDirectory; members: RegistrationVersion[] }[] = [];
  for (const [path, files] of directories) {
    const members = [...files.values()].filter((file): file is RegistrationVersion => file !== null)
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (members.length !== files.size) continue;
    const directoryVersion = createHash("sha256").update(JSON.stringify(members)).digest("hex");
    groups.push({ reference: { runId, path, directoryVersion, fileCount: members.length }, members });
  }
  return groups;
}
