import { RESOLVER_ONLY_TEST_POLICY } from "../../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";
import { AppDatabase, runtimePersistence } from "@zhujun/agentloop";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgentRuntime } from "../../src/platform/runtime-factory.ts";
import { createRuntimeHostHttpServer } from "../../src/runtime-host/api/runtime-host-api.ts";
import { model as syntheticModel } from "./platform-synthetic-model.ts";

let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
let database: AppDatabase | undefined;
let server: ReturnType<typeof createRuntimeHostHttpServer> | undefined;
process.on("message", async (message: any) => {
  try {
    if (message.type === "stop") {
      runtime?.drain(); await new Promise<void>(resolve => { server?.close(() => resolve()); server?.closeAllConnections(); });
      await runtime?.close(); await database?.close(); process.exit(0);
    }
    if (message.type !== "start") return;
    const { deployment, release, root, routerUrl, token } = message;
    database = new AppDatabase(join(root, "kernel.sqlite"));
    const domain = message.modelModule ? await import(pathToFileURL(message.modelModule).href) : undefined;
    const module = message.modulePath ? (await import(pathToFileURL(message.modulePath).href)).default : {
      manifest: { schema: "agentloop.agentManifest/v1", agentId: deployment.agentId, displayName: deployment.agentId, description: "Synthetic isolated test module", capabilities: [] }, prepare: () => ({}),
    };
    const authorize = async (path: string, body: unknown) => {
      const response = await fetch(new URL(path, routerUrl), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`platform_authorization_${response.status}`);
      return response.status === 204 ? undefined : await response.json();
    };
    runtime = await createAgentRuntime({ runtimeId: deployment.runtimeId, deployment, release, module, catalogue: database, state: runtimePersistence(database), namespace: deployment.runtimeId,
      workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") }, maxConcurrentRuns: 2, attachmentToken: token, attachmentBaseUrl: routerUrl,
      runOptions: { modelFactory: () => domain?.createModel?.(message.scenario) ?? syntheticModel, modelKeys: ["fixture"], requireExplicitModel: true, maxSteps: 15, promptLayout: "history-prefix-v1" },
      ...(domain?.planner ? { workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: domain.planner } : {}),
      moduleConfig: message.moduleConfig,
      authorize: envelope => authorize("/v1/internal/agent-authorization", envelope).then(() => {}),
      moduleAccess: subject => authorize("/v1/internal/module-access", { runtimeId: deployment.runtimeId, subject }),
    });
    server = createRuntimeHostHttpServer(runtime.host, { dispatchToken: token, models: [{ key: "fixture", displayName: "Synthetic validation model", supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1"] }] });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    process.send?.({ type: "ready", endpoint: `http://127.0.0.1:${(server.address() as any).port}`, pid: process.pid });
  } catch (error) { process.send?.({ type: "error", error: error instanceof Error ? error.message : String(error) }); }
});
