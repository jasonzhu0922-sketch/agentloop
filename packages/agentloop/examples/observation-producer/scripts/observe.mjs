import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

// Neutral producer example: an immutable local input stands in for a source.
// Acquisition/cache policy belongs to this producer, never to Runtime identity.
const [request, source, output] = process.argv.slice(2);
const datasetText = fs.readFileSync(source, "utf8");
JSON.parse(datasetText); // Validate syntax without reserializing numeric values.
const cachePath = path.join(process.env.AGENTLOOP_WORKSPACE_ROOT, ".neutral-cache.json");
const key = createHash("sha256").update(request + datasetText).digest("hex");
let cached;
try { cached = JSON.parse(fs.readFileSync(cachePath, "utf8")); } catch { /* No previous acquisition. */ }
const reused = cached?.key === key;
if (!reused) {
  cached = { key, origin: randomUUID(), collectedAt: new Date().toISOString() };
  fs.writeFileSync(cachePath, JSON.stringify(cached));
}
const acquisition = { kind: reused ? "reuse" : "fresh", origin: cached.origin, collectedAt: cached.collectedAt };
const text = '{"dataset":' + datasetText
  + ',"scope":' + request
  + ',"coverage":{"sourceComplete":true,"range":"selected"},"status":"ok","caveats":[]'
  + ',"acquisition":' + JSON.stringify(acquisition)
  + ',"publicationId":' + JSON.stringify(randomUUID()) + '}';
// Both fresh acquisition and reuse materialize the authorized publication.
// The new file/call ID does not turn reused values into independent evidence.
fs.writeFileSync(output, text);
process.stdout.write(text);
