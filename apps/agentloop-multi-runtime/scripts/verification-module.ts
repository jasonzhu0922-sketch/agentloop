import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyExternalModule } from "@zhujun/agentloop-agent";
import { workspaceAgents } from "../src/runtime-host/workspace-agents.ts";

// Keep the package under the workspace for Node dependency resolution. No live Host state.
export async function verificationModule(agentId: string) {
  const source = workspaceAgents.get(agentId);
  if (!source) throw Error("invalid_workspace_agent");
  const parent = resolve("data", "verification");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, agentId + "-"));
  const moduleRoot = join(root, "module");
  const { inventoryPath, inventorySha256 } = await source.build(moduleRoot);
  const entry = await verifyExternalModule(inventoryPath, inventorySha256);
  const { default: implementation } = await import(pathToFileURL(entry).href);
  if (implementation.manifest.agentId !== agentId) throw Error("agent_manifest_mismatch");
  return { root, moduleRoot, implementation, inventorySha256 };
}

export async function verifyDownload(root: string, name: string, file: {
  bytes: number; sha256?: string; registration?: { versionId: string };
}, content: Uint8Array) {
  const digest = createHash("sha256").update(content).digest("hex");
  if (content.length !== file.bytes || digest !== file.sha256 || digest !== file.registration?.versionId)
    throw Error("download_version_mismatch");
  await writeFile(join(root, name), content, { flag: "wx" });
}
