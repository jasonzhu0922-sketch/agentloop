import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { materializeExternalModule } from "../src/platform/module-package.ts";

/** Trusted offline packaging CLI. The recipe is deployment-owned, never a task input. */
const path = process.argv[2];
if (!path) throw new Error("Usage: node scripts/materialize-agent-module.ts <reviewed-recipe.json>");
const recipePath = resolve(path), base = dirname(recipePath);
const recipe = JSON.parse(await readFile(recipePath, "utf8")) as { schema: string; sourceRoot: string; destination: string; files: string[]; entryPath: string; generatedFiles?: { path: string; content: string }[] };
if (recipe.schema !== "agentloop.moduleRecipe/v1" || !Array.isArray(recipe.files) || typeof recipe.entryPath !== "string") throw new Error("invalid_module_recipe");
const entrySource = resolve(base, recipe.entryPath);
const result = await materializeExternalModule({ sourceRoot: resolve(base, recipe.sourceRoot), destination: resolve(base, recipe.destination), files: recipe.files, entry: { path: "module.mjs", content: await readFile(entrySource, "utf8") }, generatedFiles: recipe.generatedFiles });
process.stdout.write(JSON.stringify({ inventorySha256: result.inventorySha256, inventoryPath: result.inventoryPath, packagedAt: result.packagedAt }) + "\n");
