import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { registrations } from "./builtin-agents.ts";
import { verifyExternalModule } from "@zhujun/agentloop-agent";

export async function packageDesktopAgents(root) {
  const inventory = [];
  for (const { agentId, desktop } of registrations) {
    const { packageModule, adapter, ...metadata } = desktop;
    const release = await packageModule(join(root, "agents", agentId));
    const target = adapter && "adapters/" + agentId + ".mjs";
    if (adapter) await build({
      entryPoints: [fileURLToPath(new URL("../../../agents/" + adapter, import.meta.url))],
      outfile: join(root, "agents", target), bundle: true, platform: "node", format: "esm", packages: "external",
    });
    await verifyExternalModule(release.inventoryPath, release.inventorySha256);
    inventory.push({ agentId, desktop: { ...metadata, adapter: target } });
  }
  await writeFile(join(root, "agents", "registry.mjs"), "export const registrations = " + JSON.stringify(inventory) + ";\n");
}
