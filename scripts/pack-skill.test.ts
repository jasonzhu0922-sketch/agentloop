import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packSkill } from "./pack-skill.ts";

test("knowledge-only Skill is portable without actions and rejects inconsistent or private inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "skill-knowledge-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const description = "Review plain text";
  await writeFile(join(root,"SKILL.md"), "---\nname: plain-review\ndescription: "+description+"\n---\nReview the supplied text.\n");
  await assert.rejects(packSkill(root), /agentloop.skill.json/);
  const declaration = {
    schema:"agentloop.skillDeclaration/v1", identity:{name:"plain-review",description},
    activation:{semanticTags:["review"],intentExamples:[]},
    workflow:{roles:["qa"],artifactKinds:["none"],sourceKinds:[],qaKinds:["content"],requiredSkills:[]},
  };
  const declare = (changes = {}) => writeFile(join(root,"agentloop.skill.json"), JSON.stringify({...declaration,...changes}));
  await declare({identity:{name:"other",description}});
  await assert.rejects(packSkill(root), /identity/);
  await declare({execution:{manifest:"agentloop.executors.json"}});
  await assert.rejects(packSkill(root), /execution.manifest/);
  await declare();
  const first = await packSkill(root);
  assert.equal(first.files.length, 2);
  assert.deepEqual((await packSkill(root)).bytes, first.bytes);
  await writeFile(join(root,".env"), "EXAMPLE=fixture");
  await assert.rejects(packSkill(root), /skill_upload_invalid/);
});

test("contrast action uses the AA boundary and rejects invalid color values", () => {
  const script = fileURLToPath(new URL("../examples/skills/color-contrast/scripts/measure.cjs", import.meta.url));
  const run = (color:string) => JSON.parse(execFileSync(process.execPath,[script,color,"#FFFFFF"],{encoding:"utf8",stdio:"pipe"}));
  assert.deepEqual(run("#000000"), {ratio:21,normalAA:true,largeAA:true});
  assert.equal(run("#767676").normalAA,true);
  assert.equal(run("#777777").normalAA,false);
  assert.equal(run("#FFFFFF").largeAA,false);
  assert.throws(()=>run("#XYZXYZ"),/foreground/);
});
