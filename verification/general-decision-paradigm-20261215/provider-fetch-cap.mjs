import { writeFileSync } from "node:fs";

const cap = Number(process.env.AGENTLOOP_PROVIDER_HTTP_CAP ?? "0");
if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("Set AGENTLOOP_PROVIDER_HTTP_CAP to a positive integer");
const output = process.env.AGENTLOOP_PROVIDER_HTTP_COUNT_FILE;
const originalFetch = globalThis.fetch.bind(globalThis);
let count = 0;
globalThis.fetch = (async (input, init) => {
  if (count >= cap) throw new Error("Approved Provider HTTP request cap reached");
  count++;
  return originalFetch(input, init);
});
process.on("exit", () => {
  if (output) writeFileSync(output, JSON.stringify({ count, cap }));
});
