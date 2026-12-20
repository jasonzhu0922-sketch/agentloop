import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const bytes = value => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
const sha = value => createHash("sha256").update(value).digest("hex");
const fixtureEndpoint = url => new URL(url).hostname === "dashscope.aliyuncs.com" && /\/chat\/completions$/.test(new URL(url).pathname);

function fields(value) {
  return Object.fromEntries(Object.entries(value ?? {}).map(([k, v]) => [k, bytes(v)]).sort((a, b) => b[1] - a[1]));
}

// The execution renderer has a known JSON envelope. Use it only to count the
// bytes of rendered fields. This does not infer source identity or authority.
function executionFields(section) {
  const first = section?.content.indexOf("\n") ?? -1;
  const last = section?.content.lastIndexOf("\n") ?? -1;
  if (!section?.content.startsWith('<execution_context source="server">\n') || last <= first) return;
  const view = JSON.parse(section.content.slice(first + 1, last));
  return { view, sizes: { top: fields(view), workingSet: fields(view.decisionWorkingSet),
    currentEvidence: fields(view.decisionWorkingSet?.currentEvidence), stepFrame: fields(view.loopStepFrame),
    currentPlanStep: fields(view.currentPlanStep), currentDecisionView: fields(view.loopStepFrame?.currentDecisionView),
    decisionContract: fields(view.loopStepFrame?.currentDecisionView?.contract),
  } };
}

const fingerprints = value => Object.fromEntries(Object.entries(value ?? {}).map(([k, v]) => [k, sha(JSON.stringify(v))]));
function commonBytes(a, b) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  let i = 0;
  while (i < Math.min(aa.length, bb.length) && aa[i] === bb[i]) i++;
  return i;
}

function matchedStrings(root, targets) {
  const matches = [];
  function visit(value, path = "") {
    if (typeof value === "string") {
      for (const [name, target] of Object.entries(targets)) if (target && value.includes(target)) {
        matches.push({ path, matched: name, bytes: bytes(target), relation: value === target ? "equal" : "contained" });
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, path + "/" + key);
    }
  }
  visit(root);
  return matches;
}

function describe(frame, wire) {
  const messages = wire.messages;
  const tail = messages.at(-1);
  const history = messages.slice(1, -1);
  const native = history.map((item, index) => {
    const receipt = item.role === "tool" ? item.content : undefined;
    let route;
    try {
      const x = JSON.parse(receipt);
      if (typeof x.text === "string") route = x.text;
      else if (Array.isArray(x.content)) route = x.content.find(part => part.type === "text")?.text;
    } catch {}
    return { item, index, receipt, route };
  });
  const base = executionFields(frame.sections.find(section => section.key === "runtime.base"));
  const profile = { top: base?.view, step: base?.view?.currentPlanStep, decision: base?.view?.loopStepFrame?.currentDecisionView };
  const comparable = Object.fromEntries(Object.entries(profile).map(([k, v]) => [k, fingerprints(v)]));
  const tailText = tail.content;
  frame.comparable = comparable;
  frame.tailText = tailText;
  frame.history = history.map(item => sha(JSON.stringify(item)));
  frame.stable = sha(JSON.stringify(messages[0]));
  frame.tools = sha(JSON.stringify(wire.tools));
  return {
    phase: frame.phase, layout: frame.layout, fieldAccounting: "canonical_execution_projection_before_layout", inputShape: { toolCount: wire.tools.length, toolBytes: bytes(wire.tools),
      stableMessageBytes: bytes(messages[0]), tailMessageBytes: bytes(tail), historyBytes: bytes(history),
      history: native.map(({ item, index, receipt, route }) => ({
        index, role: item.role, bytes: bytes(item), contentBytes: bytes(item.content ?? ""),
        reasoningBytes: bytes(item.reasoning_content ?? ""), toolCalls: item.tool_calls?.length ?? 0,
        routeTextBytes: route === undefined ? undefined : bytes(route),
        matchingTailStrings: receipt && base ? matchedStrings(base.view, { nativeReceipt: receipt, nativeRouteText: route }) : undefined,
      })),
    },
    sectionBytes: frame.sections.map(section => ({ key: section.key, stability: section.stability, bytes: bytes(section.content) })),
    executionFields: base?.sizes,
    historyFingerprints: history.map(item => sha(JSON.stringify(item))),
  };
}

export function installRouteWireAudit() {
  const context = new AsyncLocalStorage();
  const originalFetch = globalThis.fetch;
  const observed = [];
  globalThis.fetch = async (url, init) => {
    const frame = context.getStore();
    if (frame && fixtureEndpoint(url) && typeof init?.body === "string") {
      const wire = JSON.parse(init.body);
      if (Array.isArray(wire.messages) && wire.messages.at(-1)?.role === "system") {
        observed.push({ frame, description: describe(frame, wire) });
      }
    }
    return originalFetch(url, init);
  };
  function wrap(model) {
    return new Proxy(model, { get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "complete" && key !== "streamComplete") return value.bind(target);
      return async (invocation, ...args) => {
        const frame = { phase: invocation.phase, layout: invocation.promptLayout, sections: invocation.runtimeContext?.promptSections?.sections ?? [] };
        return context.run(frame, async () => {
          const r = await value.call(target, invocation, ...args);
          frame.usage = { input: r.usage?.inputTokens, hits: r.usage?.cacheReadInputTokens,
            misses: r.usage?.inputTokensNoCache, reported: r.cacheUsageReporting, wireVerified: r.promptDiagnostics?.attempts?.at(-1)?.contextPresentation?.wireVerified };
          return r;
        });
      };
    } });
  }
  function finish() {
    const rows = observed.filter(entry => entry.frame.usage);
    const execution = rows.filter(entry => entry.frame.phase === "execution");
    assert.equal(execution.length, 3);
    assert.equal(new Set(execution.map(e => e.frame)).size, 3);
    const stableTail = Object.fromEntries(Object.keys(execution[0].frame.comparable).map(group => {
      const [first, ...rest] = execution;
      const keys = Object.keys(first.frame.comparable[group]).filter(key => rest.every(r =>
        r.frame.comparable[group][key] === first.frame.comparable[group][key]));
      const sizes = first.description.executionFields[{top:"top",step:"currentPlanStep",decision:"currentDecisionView"}[group]];
      return [group, Object.fromEntries(keys.map(key => [key, sizes[key]]))];
    }));
    const continuity = execution.slice(1).map((e, i) => {
      const before = execution[i].frame, after = e.frame;
      return { from: i + 1, to: i + 2, stableSystemSame: after.stable === before.stable, toolsSame: after.tools === before.tools,
        historyIsAppend: before.history.every((fingerprint, n) => fingerprint === after.history[n]) && before.history.length < after.history.length,
        tailTextCommonPrefixBytes: commonBytes(before.tailText, after.tailText) };
    });
    const output = rows.map((e, i) => ({ request: i + 1, ...e.description, usage: e.frame.usage }));
    return { requests: output, stableTail, continuity };
  }
  return { wrap, finish, close() { globalThis.fetch = originalFetch; observed.splice(0); } };
}
