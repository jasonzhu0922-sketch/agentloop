import {fileURLToPath,pathToFileURL} from "node:url";import {resolve as pathResolve} from "node:path";
const root=pathResolve(fileURLToPath(new URL(".",import.meta.url)),"business-candidate");
export async function resolve(specifier,context,nextResolve){if(specifier==="@zhujun/agentloop")return {url:pathToFileURL(pathResolve(root,"dist/index.js")).href,shortCircuit:true};if(specifier==="@zhujun/agentloop/package.json")return {url:pathToFileURL(pathResolve(root,"package.json")).href,shortCircuit:true};return nextResolve(specifier,context);}
