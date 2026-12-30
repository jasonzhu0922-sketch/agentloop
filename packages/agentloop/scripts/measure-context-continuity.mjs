// Read-only, offline. Emit bounded counters only, never raw messages or tool arguments.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function counters(source, keys) {
  return Object.fromEntries(keys.map(k => [k, Number.isFinite(source?.[k]) ? source[k] : null]));
}

function inspect(archive) {
  const directory = join(archive, "events");
  const rows = readdirSync(directory).filter(n => n.endsWith(".json")).flatMap(name => {
    const bytes = readFileSync(join(directory, name));
    assert.ok(name.endsWith(createHash("sha256").update(bytes).digest("hex") + ".json"));
    return JSON.parse(bytes);
  }).sort((a,b) => a.seq - b.seq);
  const requests = [], assemblies = [], compressions = [];
  let refusal;
  for (const [index, row] of rows.entries()) {
    assert.equal(row.seq, index + 1);
    assert.ok(row.run_id === rows[0].run_id);
    const d = JSON.parse(row.payload_json);
    if (row.type === "context.assembled") {
      assemblies.push({seq: row.seq, ...counters(d, ["contextEpoch","estimatedInputTokens","usableInputTokens","projectedMessageCount"]),
        ...counters(d.decisionWorkingSet?.transport, ["nativeToolResultCharacters","materializedResultCharacters","capacityReleasedReads","domainTransferred"])});
    }
    if (row.type === "context.compacted") compressions.push({seq:row.seq,
      ...counters(d, ["contextEpoch","estimatedTokensBefore","estimatedTokensAfter","firstKeptMessageIndex"])});
    if (row.type === "model.request.completed") {
      const diag = d.promptDiagnostics?.attempts?.at(-1);
      const history = diag?.historyContinuity;
      requests.push({seq:row.seq, phase:d.phase, layout:d.promptDiagnostics?.promptLayout ?? null,
        change:history?.change ?? null, ...counters(history, ["itemCount","commonPrefixItems"]),
        tools:diag?.toolCatalog?.count ?? null,
        ...counters(d.usage, ["inputTokens","cacheReadInputTokens","inputTokensNoCache","outputTokens"]),
        ...counters(d, ["durationMs"])});
    }
    if (row.type === "run.failed" && d.details?.reason === "no_feasible_retention_boundary")
      refusal = {seq:row.seq, ...counters(d.details, ["fixedTokens","necessaryEvidenceTokens","retainedTokens","usableInputTokens"]),
        ...counters(d.details.fixedBreakdown, ["authorityAndBaseRuntimeTokens","toolSchemaTokens","protectedSkillsAndDynamicRuntimeTokens"])};
  }
  assert.match(rows[0].run_id, /^[a-f0-9-]{36}$/);
  return {run:rows[0].run_id.slice(0,8), eventCount:rows.length, assemblies, requests, compressions, refusal};
}

assert.ok(process.argv.length > 2, "Supply local Run archive directories");
console.log(JSON.stringify(process.argv.slice(2).map(inspect), null, 2));
