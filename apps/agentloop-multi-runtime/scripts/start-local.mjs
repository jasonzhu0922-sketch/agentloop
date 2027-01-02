import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { runtimeHostPaths, assertRuntimeHistoryConfiguration } from "./local-deployment-paths.mjs";
import { colorizeTerminalLogLabel } from "@zhujun/agentloop";
import { ensureLocalRuntimeTools, localRuntimeHostEnvironment } from "../../../packages/agentloop-agent/runtime-tools/local-runtime-tools.mjs";
import { localServiceEnvironment } from "./local-service-environment.mjs";
import { loadLocalLaunchEnvironment } from "./local-launch-environment.mjs";
import { readHostEntries } from "../src/platform/deployment-config.ts";
import { packageReportAgent } from "./package-report-agent.ts";
import { prepareLocalReportHosts } from "./local-report-hosts.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadLocalLaunchEnvironment(appRoot);
const tempRoot = await mkdtemp(join(tmpdir(), "agentloop-multi-runtime-"));
const runtimeCount = parseRuntimeCount(process.argv.slice(2));
const routerPort = positiveInteger(process.env.PORT, 8788);
const webPort = positiveInteger(process.env.WEB_PORT, 5174);
const runtimePort = positiveInteger(process.env.RUNTIME_BASE_PORT, 8791);
const runtimeHost = process.env.RUNTIME_HOST ?? "127.0.0.1";
// Trusted deployment paths only; each business module runs in its own ordinary Host.
let extraHostPaths = JSON.parse(process.env.AGENT_HOST_CONFIG_PATHS ?? "[]");
if (!Array.isArray(extraHostPaths) || extraHostPaths.some(path => typeof path !== "string")) throw new Error("AGENT_HOST_CONFIG_PATHS must be a JSON path array");
const preparedReportHosts = await prepareLocalReportHosts({
  appRoot, tempRoot, hostPaths: extraHostPaths,
  platformConfigPath: process.env.AGENT_PLATFORM_CONFIG_PATH, packageReportAgent,
});
extraHostPaths = preparedReportHosts.hostPaths;
const localPlatformConfigPath = preparedReportHosts.platformConfigPath;
const refreshLocalLatestReportAgent = !!preparedReportHosts.inventorySha256;
if (refreshLocalLatestReportAgent) process.stdout.write(`Packaged latest Report Agent source for this launch (${preparedReportHosts.inventorySha256}).\n`);
const extraHosts = await Promise.all(extraHostPaths.map(async path => {
  const configPath = path.startsWith(tempRoot) ? path : resolve(appRoot, path);
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const instances = await readHostEntries(configPath, raw.runtimeId);
  const config = instances[0];
  const endpoint = new URL(config.deployment.endpoint);
  if (endpoint.hostname !== runtimeHost || endpoint.protocol !== "http:" || !endpoint.port) throw new Error("Local Agent Host endpoint must match RUNTIME_HOST and use an explicit HTTP port");
  return { ...config, instances, configPath, port: positiveInteger(endpoint.port), environment: raw.environment ?? {} };
}));
const routerHost = process.env.HOST ?? "127.0.0.1";
const publicRouterHost = process.env.PUBLIC_HOST ?? (routerHost === "0.0.0.0" ? "127.0.0.1" : routerHost);
const publicRouterUrl = process.env.ROUTER_URL ?? `http://${publicRouterHost}:${routerPort}`;
const dispatchToken = process.env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123";
const attachmentToken = process.env.RUNTIME_ATTACHMENT_TOKEN ?? "development-attachment-token-123";
const runtimeDataRoot = resolve(appRoot, process.env.RUNTIME_DATA_ROOT ?? "./data/local");
const sharedStateDatabasePath = resolve(appRoot, process.env.AGENTLOOP_STATE_SQLITE_PATH ?? join(runtimeDataRoot, "agentloop.db"));
const sharedWorkspaceRoot = resolve(appRoot, process.env.RUNTIME_WORKSPACE_ROOT ?? join(runtimeDataRoot, "workspace"));
const providerConfigPath = resolve(
  appRoot,
  process.env.LLM_PROVIDER_CONFIG_PATH ?? "./config/llm-providers.json",
);
if (process.env.MCP_SERVERS_CONFIG_PATH || existsSync(resolve(appRoot,"config/mcp-servers.json"))) {
  console.warn("Legacy Host MCP file ignored. Preview with scripts/preview-host-capabilities.ts and bind operations in Router.");
}
if (!existsSync(providerConfigPath)) {
  throw new Error(`LLM_PROVIDER_CONFIG_PATH does not exist: ${providerConfigPath}. Copy config/llm-providers.example.json first.`);
}
const stepExecutionStrategyConfigPath = resolve(
  appRoot,
  process.env.STEP_EXECUTION_STRATEGY_CONFIG_PATH ?? "./config/step-execution-strategy.json",
);
if (!existsSync(stepExecutionStrategyConfigPath)) {
  throw new Error(`STEP_EXECUTION_STRATEGY_CONFIG_PATH does not exist: ${stepExecutionStrategyConfigPath}.`);
}
const practiceProfileConfigPath = resolve(
  appRoot,
  process.env.PRACTICE_PROFILE_CONFIG_PATH ?? "./config/practice-profiles.json",
);
if (!existsSync(practiceProfileConfigPath)) {
  throw new Error(`PRACTICE_PROFILE_CONFIG_PATH does not exist: ${practiceProfileConfigPath}.`);
}
const providerEnvFileSetting = process.env.LLM_PROVIDER_ENV_FILE;
const providerEnvFile = resolve(appRoot, providerEnvFileSetting ?? "./.env");
if (providerEnvFileSetting !== undefined && !existsSync(providerEnvFile)) {
  throw new Error(`LLM_PROVIDER_ENV_FILE does not exist: ${providerEnvFile}`);
}
const providerEnvFiles = existsSync(providerEnvFile) ? [providerEnvFile] : [];
const localEnvFiles = existsSync(join(appRoot, ".env")) ? [join(appRoot, ".env")] : [];
const providerEnvironment = existsSync(providerEnvFile) ? parseEnv(readFileSync(providerEnvFile, "utf8")) : {};
const modelCredentialKeys = Object.values(JSON.parse(readFileSync(providerConfigPath, "utf8")).providers ?? {})
  .flatMap(provider => typeof provider.apiKeyEnv === "string" ? [provider.apiKeyEnv] : []);
const runtimeStateBackend = process.env.AGENTLOOP_RUNTIME_STATE_BACKEND
  ?? providerEnvironment.AGENTLOOP_RUNTIME_STATE_BACKEND
  ?? "redis";
const runtimeHistoryUrl = process.env.RUNTIME_HISTORY_DATABASE_URL
  ?? process.env.AGENTLOOP_ROUTER_STATE_DATABASE_URL
  ?? process.env.AGENTLOOP_STATE_DATABASE_URL
  ?? process.env.RUNTIME_HISTORY_TIDB_URL
  ?? process.env.RUNTIME_SUMMARY_TIDB_URL
  ?? providerEnvironment.RUNTIME_HISTORY_DATABASE_URL
  ?? providerEnvironment.AGENTLOOP_ROUTER_STATE_DATABASE_URL
  ?? providerEnvironment.AGENTLOOP_STATE_DATABASE_URL
  ?? providerEnvironment.RUNTIME_HISTORY_TIDB_URL
  ?? providerEnvironment.RUNTIME_SUMMARY_TIDB_URL
  ?? "mysql://root@127.0.0.1:4000/agentloop_router";
assertRuntimeHistoryConfiguration({
  ...providerEnvironment,
  ...process.env,
  AGENTLOOP_RUNTIME_STATE_BACKEND: runtimeStateBackend,
  RUNTIME_HISTORY_DATABASE_URL: runtimeHistoryUrl,
});
// Local development has no container image to own execution dependencies.
// Provision them before launching Hosts, then make the venv the first PATH entry.
const runtimeToolsBin = await ensureLocalRuntimeTools({ appRoot });
try {
  await assertPortsAvailable([
    { label: "Router", host: routerHost, port: routerPort },
    { label: "Web", host: routerHost, port: webPort },
    ...Array.from({ length: runtimeCount }, (_, index) => ({
      label: `Runtime Host general-${String(index + 1).padStart(2, "0")}`,
      host: runtimeHost,
      port: runtimePort + index,
    })),
    ...extraHosts.map(item => ({ label: `Runtime Host ${item.deployment.runtimeId}`, host: runtimeHost, port: item.port })),
  ]);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
await mkdir(dirname(sharedStateDatabasePath), { recursive: true });
await mkdir(sharedWorkspaceRoot, { recursive: true });
const configPath = join(tempRoot, "runtimes.json");
const config = {
  schema: "agentloop.multiRuntimeConfig/v1",
  runtimes: Array.from({ length: runtimeCount }, (_, index) => {
    const ordinal = String(index + 1).padStart(2, "0");
    return {
      id: `general-${ordinal}`,
      endpoint: `http://${runtimeHost}:${runtimePort + index}`,
      profile: "general",
      capabilities: ["document"],
      maxConcurrentRuns: positiveInteger(process.env.MAX_CONCURRENT_RUNS, 2),
    };
  }),
};
await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

const children = [];
// A Router can fail before the first health probe yields. Initialize this
// before registering any child exit handler so that failure remains reportable.
let closing = false;
const common = localRuntimeHostEnvironment({
  ...process.env,
  AGENTLOOP_RUNTIME_STATE_BACKEND: runtimeStateBackend,
  RUNTIME_HISTORY_DATABASE_URL: runtimeHistoryUrl,
  AGENTLOOP_RUNTIME_REDIS_URL: process.env.AGENTLOOP_RUNTIME_REDIS_URL ?? providerEnvironment.AGENTLOOP_RUNTIME_REDIS_URL ?? "redis://127.0.0.1:6379",
  AGENTLOOP_RUNTIME_REDIS_NAMESPACE: process.env.AGENTLOOP_RUNTIME_REDIS_NAMESPACE ?? providerEnvironment.AGENTLOOP_RUNTIME_REDIS_NAMESPACE ?? "agentloop-runtime-state",
  RUNTIME_DISPATCH_TOKEN: dispatchToken,
  RUNTIME_ATTACHMENT_TOKEN: attachmentToken,
  // Child stdout is piped so this launcher can add a Runtime prefix.  The
  // Host therefore cannot see the user's TTY and needs an explicit default.
  AGENTLOOP_LOG_COLOR: process.env.NO_COLOR === undefined
    ? (process.env.AGENTLOOP_LOG_COLOR ?? "always")
    : "never",
}, runtimeToolsBin);
const defaultWebOrigins = [...new Set([
  `http://${routerHost}:${webPort}`,
  `http://${publicRouterHost}:${webPort}`,
  `http://localhost:${webPort}`,
  `http://127.0.0.1:${webPort}`,
])].join(",");
children.push(start("router", "src/router/main.ts", {
  ...common,
  HOST: routerHost,
  PORT: String(routerPort),
  RUNTIME_CONFIG_PATH: configPath,
  SKILL_ASSET_ROOT: resolve(runtimeDataRoot, "skill-assets"),
  SKILL_DEPLOYMENT_TEMPLATES: JSON.stringify([
    { agentId: "general-agent", modelCredentialKeys, skillDirectories: JSON.parse(readFileSync(resolve(appRoot, process.env.SKILL_DIRECTORIES_CONFIG_PATH ?? "config/skill-directories.json"), "utf8")).customSkillDirectories ?? [], environment: { ROUTER_URL: publicRouterUrl, WORKSPACE_ROOT: sharedWorkspaceRoot, LLM_PROVIDER_CONFIG_PATH: providerConfigPath, STEP_EXECUTION_STRATEGY_CONFIG_PATH: stepExecutionStrategyConfigPath, MAX_CONCURRENT_RUNS: String(positiveInteger(process.env.MAX_CONCURRENT_RUNS, 2)), PLATFORM_MODEL_CATALOG_ENABLED: process.env.PLATFORM_MODEL_CATALOG_ENABLED ?? providerEnvironment.PLATFORM_MODEL_CATALOG_ENABLED ?? "0" } },
    ...extraHosts.flatMap(host => host.instances.map(entry => ({...host,...entry}))).filter((item, index, all) => all.findIndex(other => other.deployment.agentId === item.deployment.agentId) === index).map(item => ({ agentId: item.deployment.agentId, modelCredentialKeys, hostConfigPath: item.configPath, environment: { ...item.environment, ROUTER_URL: publicRouterUrl, WORKSPACE_ROOT: resolve(appRoot, `data/${item.deployment.runtimeId}/workspace`), LLM_PROVIDER_CONFIG_PATH: providerConfigPath, MAX_CONCURRENT_RUNS: String(positiveInteger(process.env.MAX_CONCURRENT_RUNS, 2)), PATH: [item.moduleConfig?.python ? dirname(item.moduleConfig.python) : "", common.PATH].filter(Boolean).join(":"), PLATFORM_MODEL_CATALOG_ENABLED: "1" } })),
  ]),
  IDENTITY_SERVICE_URL: process.env.IDENTITY_SERVICE_URL ?? "http://127.0.0.1:8795",
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? defaultWebOrigins,
  ATTACHMENT_BASE_URL: process.env.ATTACHMENT_BASE_URL ?? publicRouterUrl,
  // The Router artifact catalog and Runtime Hosts must resolve the same
  // conversation-relative paths. Passing the mount only to Hosts makes
  // execution succeed while every artifact list/read fails at the Router.
  RUNTIME_WORKSPACE_ROOT: sharedWorkspaceRoot,
  ...(localPlatformConfigPath === undefined ? {} : { AGENT_PLATFORM_CONFIG_PATH: localPlatformConfigPath }),
  ...(refreshLocalLatestReportAgent ? { AGENTLOOP_LOCAL_LATEST_REPORT_AGENT: "1" } : {}),
  AGENTLOOP_STATE_DRIVER: process.env.AGENTLOOP_STATE_DRIVER ?? "sqlite",
  AGENTLOOP_STATE_SQLITE_PATH: sharedStateDatabasePath,
}, localEnvFiles));

// The Router owns initial schema setup.  Starting Hosts only after its health
// endpoint responds prevents multiple processes from competing to initialize
// a shared SQLite/WAL file during local development.
await waitForRouterHealth(publicRouterUrl);

for (let index = 0; index < runtimeCount; index += 1) {
  const ordinal = String(index + 1).padStart(2, "0");
  const runtimeId = `general-${ordinal}`;
  const hostPaths = runtimeHostPaths(appRoot, runtimeId);
  await mkdir(dirname(resolve(appRoot, hostPaths.DATABASE_PATH)), { recursive: true });
  await mkdir(dirname(resolve(appRoot, hostPaths.RUNTIME_CATALOGUE_FILE)), { recursive: true });
  await mkdir(resolve(appRoot, hostPaths.SKILL_PACKAGE_STORE_ROOT), { recursive: true });
  await mkdir(resolve(appRoot, hostPaths.RUNTIME_ARCHIVE_ROOT), { recursive: true });
  children.push(start(`runtime-${runtimeId}`, "src/runtime-host/main.ts", {
    ...common,
    HOST: runtimeHost,
    PORT: String(runtimePort + index),
    RUNTIME_ID: runtimeId,
    ...hostPaths,
    ROUTER_URL: publicRouterUrl,
    LLM_PROVIDER_CONFIG_PATH: providerConfigPath,
    STEP_EXECUTION_STRATEGY_CONFIG_PATH: stepExecutionStrategyConfigPath,
    AGENTLOOP_STATE_DRIVER: process.env.AGENTLOOP_STATE_DRIVER ?? "sqlite",
    AGENTLOOP_STATE_SQLITE_PATH: sharedStateDatabasePath,
    WORKSPACE_ROOT: sharedWorkspaceRoot,
  }, providerEnvFiles));
}
for (const item of extraHosts) {
  const runtimeId = item.deployment.runtimeId;
  const hostPaths = runtimeHostPaths(appRoot, runtimeId);
  await mkdir(dirname(hostPaths.DATABASE_PATH), { recursive: true });
  await mkdir(dirname(hostPaths.RUNTIME_CATALOGUE_FILE), { recursive: true });
  await mkdir(hostPaths.SKILL_PACKAGE_STORE_ROOT, { recursive: true });
  await mkdir(hostPaths.RUNTIME_ARCHIVE_ROOT, { recursive: true });
  await mkdir(resolve(appRoot, `data/${runtimeId}/workspace`), { recursive: true });
  const token = process.env[item.deployment.serviceTokenEnv] ?? providerEnvironment[item.deployment.serviceTokenEnv];
  if (!token || token.length < 16) throw new Error(`Missing service identity for ${runtimeId}`);
  children.push(start(`runtime-${runtimeId}`, "src/runtime-host/main.ts", {
    ...common, ...item.environment, HOST: runtimeHost, PORT: String(item.port), RUNTIME_ID: runtimeId,
    PATH: [item.moduleConfig?.python ? dirname(item.moduleConfig.python) : "", common.PATH].filter(Boolean).join(":"),
    ...hostPaths,
    AGENT_HOST_CONFIG_PATH: item.configPath, ROUTER_URL: publicRouterUrl,
    RUNTIME_DISPATCH_TOKEN: token,
    WORKSPACE_ROOT: resolve(appRoot, `data/${runtimeId}/workspace`),
    AGENTLOOP_RUNTIME_REDIS_NAMESPACE: `agentloop-runtime-state:${runtimeId}`,
    PLATFORM_MODEL_CATALOG_ENABLED: "1",
  }, providerEnvFiles));
}
children.push(start("web", "web/server.mjs", {
  ...common,
  HOST: routerHost,
  WEB_PORT: String(webPort),
  ROUTER_URL: publicRouterUrl,
  PLATFORM_MODEL_CATALOG_ENABLED: process.env.PLATFORM_MODEL_CATALOG_ENABLED ?? providerEnvironment.PLATFORM_MODEL_CATALOG_ENABLED ?? "0",
  LLM_PROVIDER_CONFIG_PATH: providerConfigPath,
  RUNTIME_CONTROL_DEV_MODE: process.env.RUNTIME_CONTROL_DEV_MODE ?? "1",
  RUNTIME_CONTROL_DEV_TOKEN: process.env.RUNTIME_CONTROL_DEV_TOKEN ?? "development-operator-token",
  RUNTIME_CONTROL_DEV_ROOT: process.env.RUNTIME_CONTROL_DEV_ROOT ?? join(runtimeDataRoot, "cloud-skills"),
  RUNTIME_CONTROL_DEV_SKILLS_ROOT: process.env.RUNTIME_CONTROL_DEV_SKILLS_ROOT ?? join(appRoot, "custom-skills"),
  RUNTIME_CONTROL_DEV_ENVIRONMENT: providerEnvFile,
}));

process.stdout.write(`Starting multi-runtime locally with ${runtimeCount + extraHosts.length} Runtime Host(s).\n`);
process.stdout.write(`Router: http://${routerHost}:${routerPort}; Web: http://${routerHost}:${webPort}\n`);
process.stdout.write(`Shared workspace: ${sharedWorkspaceRoot}; shared state: ${sharedStateDatabasePath}\n`);

function shutdown(signal) {
  if (closing) return;
  closing = true;
  for (const child of children) child.kill(signal);
  void rm(tempRoot, { recursive: true, force: true });
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

function start(label, entrypoint, environment, envFiles = []) {
  const childEnvironment = localServiceEnvironment(label === "router" ? "router" : label === "web" ? "web" : "host", environment,
    envFiles.map(file => readFileSync(file, "utf8")), { modelCredentialKeys });
  const child = spawn(process.execPath, [entrypoint], {
    cwd: appRoot,
    env: childEnvironment,
    stdio: ["inherit", "pipe", "pipe"],
  });
  const logColorOptions = {
    colorMode: childEnvironment.AGENTLOOP_LOG_COLOR,
    isTTY: process.stdout.isTTY,
    noColor: childEnvironment.NO_COLOR,
  };
  const childLogLabel = colorizeTerminalLogLabel(`[${label}]`, label, logColorOptions);
  child.stdout.on("data", (chunk) => process.stdout.write(`${childLogLabel} ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`${childLogLabel} ${chunk}`));
  child.on("exit", (code, signal) => {
    if (!closing && code !== 0) {
      process.stderr.write(`[${label}] exited with ${signal ?? `code ${code}`}\n`);
      shutdown("SIGTERM");
      process.exitCode = code ?? 1;
    }
  });
  return child;
}
function parseRuntimeCount(args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: npm run start:multi-runtime -- --runtimes <count>\n");
    process.stdout.write("       npm run start:multi-runtime -- -n <count>\n");
    process.exit(0);
  }
  const value = args.find((arg) => arg.startsWith("--runtimes=") || arg.startsWith("--runtime-count="))?.split("=", 2)[1]
    ?? valueAfter(args, "--runtimes")
    ?? valueAfter(args, "--runtime-count")
    ?? valueAfter(args, "-n")
    ?? process.env.RUNTIME_COUNT
    ?? "2";
  return positiveInteger(value, 2, 32, "runtime count");
}

function valueAfter(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function positiveInteger(value, fallback, maximum = 65_535, label = "value") {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`);
  }
  return parsed;
}

async function assertPortsAvailable(ports) {
  const conflicts = [];
  for (const port of ports) {
    if (!(await isPortAvailable(port.host, port.port))) conflicts.push(`${port.label} ${port.host}:${port.port}`);
  }
  if (conflicts.length > 0) {
    throw new Error([
      `Port(s) already in use: ${conflicts.join(", ")}`,
      "Set WEB_PORT, PORT, or RUNTIME_BASE_PORT to unused ports and retry.",
    ].join(" "));
  }
}

function isPortAvailable(host, port) {
  return new Promise((resolveAvailability) => {
    const probe = createServer();
    probe.once("error", (error) => {
      // Sandboxed environments may deny bind probes with EPERM/EACCES. Only
      // EADDRINUSE is authoritative evidence that another process owns it.
      resolveAvailability(error?.code !== "EADDRINUSE");
    });
    probe.listen(port, host, () => probe.close(() => resolveAvailability(true)));
  });
}

async function waitForRouterHealth(routerUrl, timeoutMs = 30_000) {
  const healthUrl = new URL("/healthz", `${routerUrl.replace(/\/$/, "")}/`);
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`Router did not become healthy within ${timeoutMs}ms: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
