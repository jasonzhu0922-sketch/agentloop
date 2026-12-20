import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSourceTools } from "../src/tools/source-tools.ts";
import { createVisibleDirectoryTools } from "../src/tools/visible-directory-tools.ts";
import { createWebTools } from "../src/tools/web-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { createResultJsonMaterializer } from "../src/tools/result-materializer.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { createArtifactRegistrationTool } from "../src/tools/artifact-registration-tool.ts";
import { createArtifactConverterTools } from "../src/tools/artifact-converter.ts";
import type { ArtifactRegistrationService } from "../src/runtime/artifact-registration.ts";
import type { SourceRepository } from "../src/storage/repositories/source-repository.ts";
import type { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { tmpdir } from "node:os";

/** Fixtures select real registrations, with no name-to-capability table or
 * synthetic fallback. No tool is invoked. */
const executor = new ComputerExecutor(tmpdir());
const registrations = [...createComputerTools(executor), ...createVisibleDirectoryTools(), ...createWebTools(),
  ...createArtifactConverterTools(executor),
  ...createSourceTools({} as SourceRepository), createSkillLoader([]),
  createResultJsonMaterializer({} as RuntimeResultRepository, executor), createResultTool({} as RuntimeResultRepository),
  createArtifactRegistrationTool({} as ArtifactRegistrationService, async () => ({ workspaceRoot: tmpdir() }))];

export function registeredTestTools(names: Iterable<string>) {
  return [...names].map(name => {
    const tool = registrations.find(tool => tool.name === name);
    if (!tool) throw new TypeError(`Test must explicitly register its custom operation: ${name}`);
    return tool;
  });
}
