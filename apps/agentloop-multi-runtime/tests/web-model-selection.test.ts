import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createModelSelection } from "../web/user/state/model-selection.js";
import { createModelCatalog } from "../web/user/state/model-catalog.js";
import { conversationMessagesFromTurns } from "../web/user/projections/conversation-history.js";
import { persistSessions } from "../web/user/state/session-persistence.js";

const cloud = { key: "user:cloud", local: false };
const local = { key: "user:device", local: true };
const cloudModels = [{ key: "cloud-first" }, { key: "cloud-second" }];
// Deliberately interleave sources: defaulting must follow source, not list order.
const localModels = [{ key: "cloud:cloud-first" }, { key: "local:first" }, { key: "local:second" }, { key: "cloud:cloud-second" }];
const history = (id: string, key: string) => ({ id, messages: [{ id: `${id}-turn`, role: "assistant", requestedModelKey: key }] });

test("new conversations default to the first model for the execution source", () => {
  const selection = createModelSelection();
  assert.equal(selection.resolve({ conversation: { id: "new-local" }, context: local, models: localModels, loading: false }), "local:first");
  selection.choose("local:second", local);
  assert.equal(selection.resolve({ conversation: { id: "another-local" }, context: local, models: localModels, loading: false }), "local:second");
  assert.equal(selection.resolve({ conversation: { id: "new-cloud" }, context: cloud, models: cloudModels, loading: false }), "cloud-first");
  assert.equal(selection.resolve({ conversation: { id: "new-without-local-models" }, context: local, models: localModels.filter((m) => m.key.startsWith("cloud:")), loading: false }), "cloud:cloud-first");
  assert.equal(selection.resolve({ conversation: { id: "empty" }, context: local, models: [], loading: false }), "");
});

test("manual choices are remembered independently for local and cloud execution", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
  };
  const first = createModelSelection({ storage });
  assert.equal(first.resolve({ conversation: { id: "local-a" }, context: local, models: localModels, loading: false }), "local:first");
  first.choose("local:second", local);
  first.choose("cloud-second", cloud);
  assert.equal(first.resolve({ conversation: { id: "local-b" }, context: local, models: localModels, loading: false }), "local:second");
  assert.equal(first.resolve({ conversation: { id: "cloud-b" }, context: cloud, models: cloudModels, loading: false }), "cloud-second");

  const restored = createModelSelection({ storage });
  assert.equal(restored.resolve({ conversation: { id: "local-c" }, context: local, models: localModels, loading: false }), "local:second");
  assert.equal(restored.resolve({ conversation: { id: "cloud-c" }, context: cloud, models: cloudModels, loading: false }), "cloud-second");
  assert.equal(restored.resolve({ conversation: { id: "local-d" }, context: local, models: [{ key: "local:first" }], loading: false }), "local:first");
});

test("history restores the last turn selection and falls back within its model source", () => {
  const selection = createModelSelection();
  const resolve = (conversation: ReturnType<typeof history>, context = local, models = localModels) => selection.resolve({ conversation, context, models, loading: false });
  const conversation = history("last-turn", "local:first");
  conversation.messages.push({ id: "latest", role: "assistant", requestedModelKey: "local:second" });
  assert.equal(resolve(conversation), "local:second");
  assert.equal(resolve(history("local-deleted", "local:deleted")), "local:first");
  assert.equal(resolve(history("cloud-on-local", "cloud:cloud-second")), "cloud:cloud-second");
  assert.equal(resolve(history("cloud-deleted-on-local", "cloud:deleted")), "local:first");
  assert.equal(resolve(history("local-all-deleted", "local:deleted"), local, localModels.filter((m) => m.key.startsWith("cloud:"))), "cloud:cloud-first");
  assert.equal(resolve(history("cloud-history", "cloud-second"), cloud, cloudModels), "cloud-second");
  assert.equal(resolve(history("cloud-deleted", "removed"), cloud, cloudModels), "cloud-first");
});

test("loading, refreshes and control updates preserve manual choices while reopening restores history", () => {
  const selection = createModelSelection();
  const conversation = history("existing", "local:second");
  const input = { conversation, context: local, models: localModels, loading: false };
  assert.equal(selection.resolve({ ...input, models: [], loading: true }), "");
  assert.equal(selection.resolve(input), "local:second");
  selection.choose("cloud:cloud-second");
  assert.equal(selection.resolve({ ...input, models: [], loading: true }), "");
  assert.equal(selection.resolve({ ...input, models: [], loading: false }), "");
  assert.equal(selection.resolve(input), "cloud:cloud-second");
  selection.resolve({ ...input, conversation: { id: "other", messages: [] } });
  assert.equal(selection.resolve(input), "local:second");
  assert.equal(selection.resolve({ ...input, context: cloud, models: cloudModels }), "cloud-first");
});

test("requested selection survives history projection and browser recovery independently of resolved model", () => {
  for (const assignment of [undefined, { id: "failed", hasRun: false }, { id: "running", hasRun: true }]) {
    const messages = conversationMessagesFromTurns([{
      clientMessageId: "message", input: "hello", createdAt: 1, requestedModelKey: "cloud:chosen", assignment,
    }]);
    assert.equal(messages[1]?.requestedModelKey, "cloud:chosen");
  }
  const messages = conversationMessagesFromTurns([{
    clientMessageId: "message", input: "hello", createdAt: 1, requestedModelKey: "cloud:chosen",
    assignment: { id: "completed", hasRun: true },
    finalTurn: { status: "completed", modelKey: "runtime-resolved-key" },
  }]);
  let snapshot = "";
  persistSessions({ setItem(_key: string, value: string) { snapshot = value; }, removeItem() {} }, [{ id: "history", messages }]);
  const conversation = JSON.parse(snapshot)[0];
  assert.equal(conversation.messages[1].modelKey, "runtime-resolved-key");
  assert.equal(createModelSelection().resolve({ conversation, context: local, models: [{ key: "local:first" }, { key: "cloud:chosen" }], loading: false }), "cloud:chosen");
});

test("page wiring restores history after hydration and resets a new chat with a cached catalog", async () => {
  const app = await readFile(new URL("../web/user/app.js", import.meta.url), "utf8");
  let active = { id: "a", messages: [] as Array<{ id: string; role: string; requestedModelKey?: string }> };
  let context = { ...cloud, agentId: "general-agent" };
  const select = { value: "", innerHTML: "", disabled: false };
  const catalogSource = app.slice(app.indexOf("const modelCatalog = createModelCatalog("), app.indexOf("// Compatibility bridge"));
  const syncSource = app.slice(app.indexOf("function syncModelSelection()"), app.indexOf("async function loadModels()"));
  const sandbox = {
    selectedAgentId: "general-agent", createModelCatalog, modelSelection: createModelSelection(), availableModels: [], modelsLoading: false,
    $: () => select, activeConversation: () => active, modelCatalogContext: () => context,
    routerClient: { request: async () => ({ ok: true, json: async () => ({ models: cloudModels }) }) },
    localAgentFetch: async () => ({ ok: true, json: async () => ({ models: localModels }) }),
    escapeHtml: (text: string) => text, setStatus() {}, modelSelectionStatus() {},
  };
  const page = vm.runInNewContext(`${catalogSource}\n${syncSource}\n({ modelCatalog, syncModelSelection });`, sandbox);
  await page.modelCatalog.load(context);
  assert.equal(select.value, "cloud-first");
  active = history("b", "cloud-second");
  page.syncModelSelection();
  assert.equal(select.value, "cloud-second");
  active = { id: "new", messages: [] };
  await page.modelCatalog.load(context); // Same context: no catalog onChange callback.
  page.syncModelSelection();
  assert.equal(select.value, "cloud-first");
});

test("switching from a historical conversation refreshes its scoped catalog and ignores late responses", async () => {
  const app = await readFile(new URL("../web/user/app.js", import.meta.url), "utf8");
  const contextSource = app.slice(app.indexOf("function modelCatalogContext()"), app.indexOf("function syncModelSelection()"));
  let active: any = { id: "old", historySource: "router" };
  const sandbox = { sessionState: { user: { id: "u" }, authToken: "token" }, selectedAgentId: "report-agent", activeConversation: () => active };
  const context = vm.runInNewContext(`${contextSource}\nmodelCatalogContext`, sandbox);
  const old = context(); active = { id: "new" }; const current = context();
  assert.notEqual(old.key, current.key); assert.equal(old.conversationId, "old"); assert.equal(current.conversationId, undefined);
  let resolveOld!: (value: any[]) => void;
  const seen: any[] = []; const requests: any[] = [];
  const catalog = createModelCatalog({ fetchModels: (scope: any) => { requests.push(scope); return scope.conversationId ? new Promise<typeof cloudModels>(resolve => { resolveOld = resolve; }) : Promise.resolve(cloudModels); }, onChange: (state: any) => seen.push(state) });
  const first = catalog.load(old); await Promise.resolve();
  await catalog.load(current); resolveOld([]); await first;
  assert.equal(requests[0].conversationId, "old"); assert.equal(requests[1].conversationId, undefined);
  assert.deepEqual(seen.at(-1).models, cloudModels); assert.equal(catalog.accepts(current, "cloud-first"), true);
});


test("platform model default applies to unselected conversations while explicit choices remain authoritative", () => {
 const selection=createModelSelection(),models=[{key:"cloud-first"},{key:"cloud-second",isDefault:true}];
 assert.equal(selection.resolve({conversation:{id:"default"},context:cloud,models,loading:false}),"cloud-second");
 selection.choose("cloud-first",cloud);
 assert.equal(selection.resolve({conversation:{id:"explicit"},context:cloud,models,loading:false}),"cloud-first");
});
