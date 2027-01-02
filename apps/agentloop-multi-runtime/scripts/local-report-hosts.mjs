import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** Refresh opt-in source Hosts while retaining immutable deployments and their order. */
export async function prepareLocalReportHosts({ appRoot, tempRoot, hostPaths, platformConfigPath, packageReportAgent }) {
  const allReportHosts = hostPaths.map(path => ({ sourcePath: resolve(appRoot, path), raw: JSON.parse(readFileSync(resolve(appRoot, path), "utf8")) }))
    .flatMap(({sourcePath,raw})=>raw.instances?.length===1 && raw.instances[0].deployment.agentId==="report-agent"
      ? [{sourcePath,raw:raw.instances[0]}] : []);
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
    const generated = new Map();
    for (const [index, item] of reportHostRows.entries()) {
      const config = item.raw, originalRuntimeId = item.raw.deployment.runtimeId;
      const release = platform.releases.find(value => value.agentId === "report-agent" && value.releaseId === config.release?.releaseId);
      // Source refresh is a real deployment: never rewrite an old Release or reuse its endpoint.
      let refreshedRelease = generated.get(release.releaseId);
      if (!refreshedRelease) {
        const releaseId = `report-headless-${packaged.inventorySha256.slice(0, 16)}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
        refreshedRelease = { ...release, releaseId, packagedAt: packaged.packagedAt, module: { ...release.module, sha256: packaged.inventorySha256 }, skills: packaged.inventorySha256 };
        generated.set(release.releaseId, refreshedRelease);
        platform.releases.push(refreshedRelease);
      }
      const endpoint = new URL(config.deployment.endpoint ?? 'http://127.0.0.1:8791');
      endpoint.port = String(await freePort(endpoint.hostname));
      const deployment = { ...config.deployment, runtimeId: `report-source-${index}-${refreshedRelease.releaseId.slice(-20)}`, releaseId: refreshedRelease.releaseId, endpoint: endpoint.toString().replace(/\/$/, '') };
      Object.assign(config, { release: refreshedRelease, deployment, modulePath: join(packageRoot, "module-inventory.json") });
      const {endpoint:address,serviceTokenEnv,maxConcurrentRuns,...binding}=deployment;
      platform.runtimes ??= [];
      platform.runtimes.push({runtimeId:binding.runtimeId,endpoint:address,serviceTokenEnv,maxConcurrentRuns:maxConcurrentRuns ?? platform.runtimes.find(n=>n.runtimeId===originalRuntimeId)?.maxConcurrentRuns ?? 2});
      platform.deployments.push(binding);
      platform.currentReleases = [...(platform.currentReleases ?? []).filter(value => value.agentId !== 'report-agent'), { agentId: 'report-agent', releaseId: refreshedRelease.releaseId }];
      const configPath = join(tempRoot, `report-host-${index}.json`);
      await writeFile(configPath, `${JSON.stringify({schema:"agentloop.agentHost/v2",runtimeId:deployment.runtimeId,instances:[config]}, null, 2)}\n`, { mode: 0o600 });
      nextHosts.push(configPath);
    }
    // Source Host rows are packaging templates, not historical release records.
    // Older launchers refreshed these fixed IDs in SQL; resubmitting the seed
    // snapshot would conflict with the formal record before the new release boots.
    // Leave SQL history untouched and register only this launch's replacements.
    const sourceReleaseIds = new Set(generated.keys());
    platform.releases = platform.releases.filter(release => release.agentId !== "report-agent" || !sourceReleaseIds.has(release.releaseId));
    platform.deployments = platform.deployments.filter(deployment => deployment.agentId !== "report-agent" || !sourceReleaseIds.has(deployment.releaseId));
    platform.initialActive = platform.initialActive?.map(active => active.agentId === "report-agent" && sourceReleaseIds.has(active.releaseId)
      ? { ...active, releaseId: generated.get(active.releaseId).releaseId } : active);
    const nextPlatformConfigPath = join(tempRoot, "platform-latest-report-agent.json");
    await writeFile(nextPlatformConfigPath, `${JSON.stringify(platform, null, 2)}\n`, { mode: 0o600 });
    const refreshedPaths = new Map(reportHostRows.map((item, index) => [item.sourcePath, nextHosts[index]]));
    hostPaths = hostPaths.map(path => refreshedPaths.get(resolve(appRoot, path)) ?? path);
    return { hostPaths, platformConfigPath: nextPlatformConfigPath, inventorySha256: packaged.inventorySha256 };
  }
  return { hostPaths, platformConfigPath };
}

async function freePort(host) {
  const server = createServer();
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); }); });
}
