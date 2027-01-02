import { createHash } from "node:crypto";
import { AppError, type RuntimeTool, type ToolExecutionContext } from "@zhujun/agentloop";
import type { ImageGeneration } from "./services.ts";
import type { RuntimeServicesContext } from "../../runtime-services.ts";
import type { HostIntegrationConfiguration } from "../../../src/shared/integration-contracts.ts";
import type { RouterIntegrations } from "../../../src/runtime-host/service/router-integrations.ts";
import { bindImageAction, fail, maxBytes } from "./image-action.ts";

export type ImageHost = Omit<RuntimeServicesContext, "models">;
type Result = {
  isError?: boolean;
  raw?: { structuredContent?: Record<string, unknown>; content?: { type: string; mimeType?: string; data?: string }[] };
};

function originalPng(result: Result, receipt: Record<string, unknown>, id: string, requestId?: string) {
  const content = result.raw?.content;
  const images = Array.isArray(content) ? content.filter(block => block?.type === "image") : [];
  const data = images[0]?.data;
  if (images.length !== 1 || images[0].mimeType !== "image/png" || receipt.mime_type !== "image/png" ||
      typeof data !== "string" || !data.length || data.length > 4 * Math.ceil(maxBytes / 3)) fail("invalid", id, undefined, requestId);
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== receipt.size || bytes.toString("base64") !== data ||
      createHash("sha256").update(bytes).digest("hex") !== receipt.sha256) fail("corrupt", id, undefined, requestId);
  return new Response(bytes, { headers: { "content-type": "image/png" } });
}

// Both operations are private to one admitted action. Only the platform MCP
// loader handles credentials, endpoints and the wire protocol.
export function prepareImageMcp(host: ImageHost, client: RouterIntegrations, config: HostIntegrationConfiguration) {
  const servers = config.mcpServers?.filter(server => server.operationCapabilities?.some(op =>
    op.toolName === "generate_image" && op.capabilities.some(c => c.id === "design.generate_image"))) ?? [];
  if (!servers.length) return;
  if (servers.length !== 1) throw Error("ambiguous_image_mcp_binding");
  const server = servers[0]!;
  const { key } = server;
  const stamp = config.stamps["mcp:" + key];
  if (!stamp || new URL(server.url).protocol !== "https:" || server.headers || config.mcpRequestHeaders?.[key])
    throw Error("invalid_image_mcp_binding");
  const ids = new WeakMap<ToolExecutionContext, string>();
  return {
    key,
    headers(context: ToolExecutionContext) {
      const id = ids.get(context);
      return id ? { "Idempotency-Key": id } : undefined;
    },
    matches(tool: RuntimeTool<unknown>) {
      return tool.source?.id === key && (tool.source.toolName === "generate_image" || tool.source.toolName === "get_image");
    },
    generation(tools: readonly RuntimeTool<unknown>[]): ImageGeneration {
      const scoped = tools.filter(this.matches);
      const generate = scoped.find(t => t.source?.toolName === "generate_image");
      const read = scoped.find(t => t.source?.toolName === "get_image");
      return {
        source: generate?.source,
        enabled: () => !!generate && !!read,
        async request(runId, actor, prompt, signal, context) {
          if (!generate || !read || !context || typeof context === "string" || !context.execution?.actionId ||
              context.grant.actorUserId !== actor || context.grant.runId !== runId ||
              !context.grant.allowedToolNames.has("design_generate_image")) throw Error("design_provider_binding_missing");
          const envelope = await host.executionForRun(runId, actor);
          if (!envelope?.binding || envelope.binding.runtimeId !== host.runtimeId) throw Error("design_provider_binding_missing");
          const authorize = async () => {
            const current = await client.load(true, { dispatch: envelope, serverKey: key, stamp });
            if (current?.stamps["mcp:" + key] !== stamp) throw Error("design_provider_not_authorized");
          };
          await authorize().catch(() => { throw Error("design_provider_not_authorized"); });
          const binding = await bindImageAction({ state: host.state, runtimeId: host.runtimeId, envelope,
            runId, actor, prompt, actionId: context.execution.actionId, identity: stamp });
          if (!binding) fail("identity");
          const { id, first, remember } = binding;
          let requestId = binding.requestId, interruptions = 0;
          const stop = (code: Parameters<typeof fail>[0], status?: number): never => fail(code, id, status, requestId);
          // A lost reply, a running job, or a re-opened action may only read the saved ID.
          for (let attempt = 0; attempt <= 30; attempt++) {
            const submit = first && attempt === 0;
            const tool = submit ? generate : read;
            if (attempt) await authorize().catch(() => stop("unauthorized"));
            if (signal.aborted) return stop("interrupted");
            const call = { ...context, signal: AbortSignal.any([signal, AbortSignal.timeout(server.timeoutMs ?? 420000)]) };
            if (submit) ids.set(call, id);
            let result: Result;
            try {
              result = await tool.execute(call, tool.parse(submit ? { prompt } : { id })) as Result;
            } catch (error) {
              if (error instanceof AppError) {
                if (error.status === 401 || error.status === 403) return stop("unauthorized", error.status);
                if (error.status === 410) return stop("expired", 410);
                if (error.status === 409 || error.details?.code === -32602) {
                  if (submit) await remember({ conflict: true });
                  return stop(submit ? "conflict" : "invalid");
                }
              }
              if (signal.aborted || ++interruptions > 2) return stop("interrupted");
              continue;
            } finally { ids.delete(call); }
            const job = result.raw?.structuredContent;
            if (result.isError && job?.status === "not_found") return stop("uncertain");
            if (!job || job.id !== id || (job.service !== "image" && job.error !== "image_integrity_failed")) return stop("invalid");
            if (job.request_id !== undefined) {
              if (typeof job.request_id !== "string" || !/^req_[a-f0-9]{16}$/.test(job.request_id) ||
                  (requestId && job.request_id !== requestId)) return stop("invalid");
              if (!requestId) await remember({ requestId: job.request_id });
              requestId = job.request_id;
            }
            if (job.error === "image_integrity_failed") return stop("corrupt");
            if (job.status === "expired" || job.status === "deleted") return stop("expired");
            if (job.status === "failed" || job.status === "uncertain") return stop(job.status);
            if (result.isError) return stop("invalid");
            if (job.status === "running") continue;
            if (job.status !== "completed" && job.status !== "partial") return stop("invalid");
            const response = originalPng(result, job, id, requestId);
            await authorize().catch(() => stop("unauthorized"));
            if (signal.aborted) return stop("interrupted");
            return { response, job: { transport: "mcp", id, status: job.status,
              ...(requestId && { request_id: requestId }),
              ...(job.warning === "stream_incomplete_check_usage" && { warning: job.warning }) } };
          }
          return stop("interrupted");
        },
      };
    },
  };
}
