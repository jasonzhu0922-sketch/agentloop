import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("admitted consumers alone determine preparation, repository reads and direct publication lineage", () => {
  const script = fileURLToPath(new URL("../scripts/inspect-result-handoff.mjs", import.meta.url));
  execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" });
});
