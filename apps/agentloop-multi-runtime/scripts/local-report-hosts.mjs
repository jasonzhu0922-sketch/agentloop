import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** Refresh opt-in source Hosts while retaining immutable deployments and their order. */
export async function prepareLocalReportHosts({ appRoot, tempRoot, hostPaths, platformConfigPath, packageReportAgent }) {
  const allReportHosts = hostPaths.map(path => ({ sourcePath: resolve(appRoot, path), raw: JSON.parse(readFileSync(resolve(appRoot, path), "utf8")) }))
    .filter(item => item.raw?.deployment?.agentId === "report-agent");
  if (allReportHosts.length) {
    const platformSource = resolve(appRoot, platformConfigPath ?? "");
    if (!platformConfigPath || !existsSync(platformSource)) throw new Error("Local Report Agent requires AGENT_PLATFORM_CONFIG_PATH");
    const platform = JSON.parse(readFileSync(platformSource, "utf8"));
    // Validate fixed snapshots too: skipping packaging must not let Router load
    // an older release while the Hosts boot a preserved or newly published one.
    for (const { sourcePath, raw: config } of allReportHosts) {
      const release = platform.releases.find(value => value.agentId === "report-agent" && value.releaseId === config.release?.releaseId);
      const deployment = platform.deployments.find(value => value.agentId === "report-agent" && value.runtimeId === config.deployment?.runtimeId);
      if (!release || !deployment || deployment.releaseId !== release.releaseId || config.deployment.releaseId !== release.releaseId
        || config.release.agentId !== config.deployment.agentId) {
        throw new Error(`Report Agent host, deployment, and release must share an existing releaseId: ${sourcePath}; AGENT_PLATFORM_CONFIG_PATH=${platformSource}`);
      }
      if (config.localSourceRefresh === false && !isDeepStrictEqual(config.release, release)) {
        throw new Error(`Fixed Report Agent release mismatch (${release.releaseId}): ${sourcePath}; AGENT_PLATFORM_CONFIG_PATH=${platformSource}. Select the matching published platform configuration; immutable releases cannot be overwritten.`);
      }
    }
    const reportHostRows = allReportHosts.filter(item => item.raw.localSourceRefresh !== false);
    if (!reportHostRows.length) return { hostPaths, platformConfigPath };
    if (reportHostRows.some(item => allReportHosts.some(other => other.raw.localSourceRefresh === false && other.raw.release.releaseId === item.raw.release.releaseId))) {
      throw new Error("Source and fixed Report Agent Hosts must use different releaseIds");
    }
    // Keep the immutable snapshot under the workspace so its module.mjs can
    // resolve this installation's node_modules through normal Node lookup.
    const packageRoot = join(appRoot, "data/report-agent/releases", `local-latest-${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${process.pid}`);
    await mkdir(dirname(packageRoot), { recursive: true });
    const packaged = await packageReportAgent(packageRoot);
    const nextHosts = [];
    for (const [index, item] of reportHostRows.entries()) {
      const config = item.raw;
      const release = platform.releases.find(value => value.agentId === "report-agent" && value.releaseId === config.release?.releaseId);
      const refreshedRelease = { ...release, packagedAt: packaged.packagedAt, module: { ...release.module, sha256: packaged.inventorySha256 }, skills: packaged.inventorySha256 };
      Object.assign(config, { release: refreshedRelease, modulePath: join(packageRoot, "module-inventory.json") });
      platform.releases = platform.releases.map(value => value.agentId === "report-agent" && value.releaseId === release.releaseId ? refreshedRelease : value);
      const configPath = join(tempRoot, `report-host-${index}.json`);
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      nextHosts.push(configPath);
    }
    const nextPlatformConfigPath = join(tempRoot, "platform-latest-report-agent.json");
    await writeFile(nextPlatformConfigPath, `${JSON.stringify(platform, null, 2)}\n`, { mode: 0o600 });
    const refreshedPaths = new Map(reportHostRows.map((item, index) => [item.sourcePath, nextHosts[index]]));
    hostPaths = hostPaths.map(path => refreshedPaths.get(resolve(appRoot, path)) ?? path);
    return { hostPaths, platformConfigPath: nextPlatformConfigPath, inventorySha256: packaged.inventorySha256 };
  }
  return { hostPaths, platformConfigPath };
}
