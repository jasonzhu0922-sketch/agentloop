import { ToolArgumentsReferenceStore } from "../runtime/tool-arguments-reference-store.ts";
import type { ArtifactAcceptanceService } from "../acceptance/artifact-acceptance.ts";
import type { ComputerDriver } from "../computer/computer-driver.ts";
import { ComputerExecutor } from "../computer/computer-executor.ts";
import type { UploadedSourceSummary, VisibleDirectoryGrant } from "../runtime/contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { SourceRepository } from "../storage/repositories/source-repository.ts";
import type { RuntimeResultRepository } from "../runtime/runtime-result-repository.ts";
import { createArtifactConverterTools } from "./artifact-converter.ts";
import { createComputerTools } from "./computer-tools.ts";
import { createSkillLoader } from "./skill-loader.ts";
import { createSourceTools } from "./source-tools.ts";
import { createHumanLoopTool } from "./human-loop-tool.ts";
import { createResultTool } from "./result-tool.ts";
import { createExecutionInsightTool } from "./execution-insight-tool.ts";
import { createMemoryRecallTool } from "./memory-recall-tool.ts";
import type { AgentLoopMemoryPlugin } from "../runtime/memory-plugin.ts";
import { createResultJsonMaterializer } from "./result-materializer.ts";
import type { RuntimeTool } from "./tool-registry.ts";
import { createVisibleDirectoryTools } from "./visible-directory-tools.ts";

export interface CoreToolsOptions {
  executor: ComputerExecutor;
  driver?: ComputerDriver;
  acceptanceService?: ArtifactAcceptanceService;
  results?: RuntimeResultRepository;
  /** Opt-in host support for public execution findings, e.g. local Memory. */
  executionInsights?: boolean;
  memoryRecall?: { readonly memory: AgentLoopMemoryPlugin; readonly authorizeRun: (actorUserId: string, runId: string) => Promise<void> };
  pluginTools?: readonly RuntimeTool<unknown>[];
}

export function createCoreTools(options: CoreToolsOptions): readonly RuntimeTool<unknown>[] {
  return [
    createHumanLoopTool(),
    ...(options.memoryRecall ? [createMemoryRecallTool(options.memoryRecall.memory, options.memoryRecall.authorizeRun)] : []),
    ...(options.results === undefined ? [] : [createResultTool(options.results, { resolveEventData: data => new ToolArgumentsReferenceStore(options.executor.workspaceRoot).resolveEventData(data) }), createResultJsonMaterializer(options.results, options.executor),
      ...(options.executionInsights ? [createExecutionInsightTool(options.results)] : [])]),
    ...createComputerTools(options.executor, options.driver, options.acceptanceService),
    ...createArtifactConverterTools(options.executor),
    ...orderedHostTools(options.pluginTools),
  ];
}

export interface ComposeRunToolsOptions {
  coreTools: readonly RuntimeTool<unknown>[];
  sourceRepository?: SourceRepository;
  privateSkills?: readonly PrivateSkill[];
  visibleDirectories?: readonly VisibleDirectoryGrant[];
  uploadedSources?: readonly UploadedSourceSummary[];
  /** Run-scoped tools supplied by a Connector or other host integration. */
  additionalTools?: readonly RuntimeTool<unknown>[];
}

// Preserve declared kernel order. Host and discovery results can arrive in
// parallel, so their registration order must not depend on completion time.
function orderedHostTools(tools: readonly RuntimeTool<unknown>[] = []) {
  return [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function composeRunTools(options: ComposeRunToolsOptions): RuntimeTool<unknown>[] {
  const tools: RuntimeTool<unknown>[] = [...options.coreTools, ...orderedHostTools(options.additionalTools)];
  const visibleDirectories = options.visibleDirectories ?? [];
  const uploadedSources = options.uploadedSources ?? [];
  const privateSkills = options.privateSkills ?? [];
  if (visibleDirectories.length > 0) tools.push(...createVisibleDirectoryTools());
  if (uploadedSources.length > 0) {
    if (options.sourceRepository === undefined) {
      throw new TypeError("sourceRepository is required when uploadedSources are present");
    }
    tools.push(...createSourceTools(options.sourceRepository));
  }
  if (privateSkills.length > 0) tools.push(createSkillLoader(privateSkills));
  return tools;
}

export function assertNoDuplicateTools(tools: readonly RuntimeTool<unknown>[]): void {
  const names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) throw new TypeError(`Duplicate tool name: ${tool.name}`);
    names.add(tool.name);
  }
}
