import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep, isAbsolute } from "node:path";
import JSZip from "jszip";
import { inspectSkillPackage } from "@zhujun/agentloop";
import { validateSkillArchive } from "../apps/agentloop-multi-runtime/src/shared/skill-archive.mjs";
import { importSkillFiles, readSkillZip } from "../packages/agentloop-local-runtime/dist/configuration/skill-import.js";

export async function packSkill(root: string) {
  const pkg = await inspectSkillPackage(root, { normalize: false });
  if (pkg.declarationSource !== "package") throw Error("标准包需要显式 agentloop.skill.json");
  if (Boolean(pkg.declaration?.execution) !== pkg.files.includes("agentloop.executors.json"))
    throw Error("execution.manifest 与 agentloop.executors.json 必须同时提供或同时省略");
  const zip = new JSZip();
  for (const path of pkg.files) {
    zip.file(path, await readFile(join(pkg.root, path)), { createFolders: false, date: new Date(Date.UTC(2000, 0, 1)) });
  }
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  // Check the bytes with both existing readers, without accessing an account's library.
  await validateSkillArchive(bytes, { originalName: pkg.name + ".zip" });
  const temp = await mkdtemp(join(tmpdir(), "agentloop-pack-skill-"));
  try {
    const imported = await importSkillFiles(temp, readSkillZip(bytes));
    if (imported.length !== 1 || imported[0].inspection.packageHash !== pkg.packageHash)
      throw Error("ZIP 导入后与源包不一致，请核对包内文件");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return { name: pkg.name, packageHash: pkg.packageHash, files: pkg.files, bytes };
}

if (import.meta.main) {
  const [, , root, output] = process.argv;
  if (!root || !output?.endsWith(".zip")) throw Error("用法：npm run pack:skill -- <Skill 目录> <新包.zip>");
  const dir = relative(await realpath(root), await realpath(dirname(output)));
  if (!isAbsolute(dir) && dir !== ".." && !dir.startsWith(".." + sep)) throw Error("输出 ZIP 须放在 Skill 源目录外");
  const { bytes, ...summary } = await packSkill(root);
  await writeFile(output, bytes, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ ...summary, output }));
}
