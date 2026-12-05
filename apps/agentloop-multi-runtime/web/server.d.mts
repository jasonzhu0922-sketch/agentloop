import type { Server } from "node:http";
export function runtimeConfigScript(apiUrl: string, runtimeControl?: { devMode?: boolean; devToken?: string }): string;
export function staticFilePath(pathname: string): string | undefined;
export function createWebServer(options?: {
  routerUpstreamUrl?: string; desktopUpdateDirectory?: string;
  platformModelCatalog?: boolean;
  runtimeControlSocket?: string;
  runtimeControlDevMode?: boolean;
  runtimeControlDevRoot?: string;
  runtimeControlDevSkillsRoot?: string;
  runtimeControlDevToken?: string;
  runtimeControlDevConfiguration?: string;
  runtimeControlDevEnvironment?: string;
  runtimeControlDevMcpConfiguration?: string;
}): Server;
