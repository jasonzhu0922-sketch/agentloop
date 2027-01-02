import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { AgentContractError } from "./index.js";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}


interface ModuleInventory { schema: "agentloop.moduleInventory/v1"; entry: string; files: readonly { path: string; sha256: string }[] }
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function inside(root: string, path: string): string {
  if (typeof path !== "string" || !path || path.includes("\0") || /^[a-z]:/i.test(path) || isAbsolute(path) || path.includes("\\") || path.split("/").some(p => !p || p === "." || p === "..")) throw new AgentContractError("invalid_module_path", 400);
  if (/(^|\/)(?:\.env[^/]*|node_modules|\.venv|\.git|outputs?|data|config|__pycache__)(\/|$)|(?:secrets?|credentials?|\.db|\.sqlite|\.pyc)(?:\.|$)/i.test(path)) throw new AgentContractError("private_state_not_package_source", 400);
  const result = resolve(root, path); if (!result.startsWith(root + sep)) throw new AgentContractError("invalid_module_path", 400); return result;
}
/** Explicit reviewed source allowlist only. Never bundles config/secrets/state or a whole business app. */
export async function materializeExternalModule(input: { sourceRoot: string; destination: string; files: readonly string[]; entry: { path: string; content: string }; generatedFiles?: readonly { path: string; content: string }[] }): Promise<{ inventorySha256: string; inventoryPath: string; entryPath: string; packagedAt: number }> {
  const sourceRoot = await realpath(input.sourceRoot); let destination = resolve(input.destination);
  await mkdir(destination, { mode: 0o700 }); // exclusive destination: no overwrite of previous releases
  destination = await realpath(destination);
  const inventory: Array<{ path: string; sha256: string }> = [];
  if (new Set([...input.files, input.entry.path, ...(input.generatedFiles ?? []).map(f => f.path)]).size !== input.files.length + 1 + (input.generatedFiles?.length ?? 0)) throw new AgentContractError("duplicate_module_file", 400);
  for (const path of input.files) {
    const source = inside(sourceRoot, path);
    if (!(await lstat(source)).isFile() || await realpath(source) !== source) throw new AgentContractError("module_source_symlink_denied", 400);
    const content = await readFile(source); const target = inside(destination, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 }); await writeFile(target, content, { flag: "wx", mode: 0o600 });
    inventory.push({ path, sha256: digest(content) });
  }
  for (const file of input.generatedFiles ?? []) {
    const path = inside(destination, file.path); await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, file.content, { flag: "wx", mode: 0o600 }); inventory.push({ path: file.path, sha256: digest(file.content) });
  }
  const entryPath = inside(destination, input.entry.path);
  await mkdir(dirname(entryPath), { recursive: true, mode: 0o700 }); await writeFile(entryPath, input.entry.content, { flag: "wx", mode: 0o600 });
  inventory.push({ path: input.entry.path, sha256: digest(input.entry.content) });
  const document: ModuleInventory = { schema: "agentloop.moduleInventory/v1", entry: input.entry.path, files: inventory.sort((a, b) => a.path.localeCompare(b.path)) };
  const raw = canonicalJson(document); const inventoryPath = resolve(destination, "module-inventory.json");
  await writeFile(inventoryPath, raw, { flag: "wx", mode: 0o600 });
  return { inventorySha256: digest(raw), inventoryPath, entryPath, packagedAt: Date.now() };
}
export async function verifyExternalModule(inventoryPath: string, expectedSha256: string): Promise<string> {
  if (!(await lstat(inventoryPath)).isFile()) throw new AgentContractError("invalid_module_inventory",503);
  const path = await realpath(inventoryPath); const root = dirname(path); const raw = await readFile(path);
  if (digest(raw) !== expectedSha256) throw new AgentContractError("module_inventory_mismatch", 503);
  let inventory: ModuleInventory;
  try { inventory = JSON.parse(raw.toString("utf8")); }
  catch { throw new AgentContractError("invalid_module_inventory", 503); }
  if (inventory?.schema !== "agentloop.moduleInventory/v1" || !Array.isArray(inventory.files) ||
      !inventory.files.every(f => f && typeof f.path === "string" && typeof f.sha256 === "string") ||
      !inventory.files.some(f => f.path === inventory.entry) ||
      new Set(inventory.files.map(f => f.path)).size !== inventory.files.length) throw new AgentContractError("invalid_module_inventory", 503);
  const allowed = new Set(inventory.files.map(file=>file.path));
  const scan = async (directory:string):Promise<void> => {
    for (const item of await readdir(directory,{withFileTypes:true})) {
      const filename=resolve(directory,item.name);
      if (item.isDirectory() && item.name!=="node_modules") await scan(filename);
      else if (!item.isFile() || filename!==path && !allowed.has(relative(root,filename).split(sep).join("/")))
        throw new AgentContractError("unverified_module_file",503);
    }
  };
  await scan(root);
  for (const file of inventory.files) {
    const filename = inside(root, file.path);
    if (await realpath(filename) !== filename || digest(await readFile(filename)) !== file.sha256) throw new AgentContractError("module_file_integrity_mismatch", 503);
  }
  return inside(root, inventory.entry);
}
