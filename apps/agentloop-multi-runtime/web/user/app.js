import { renderProcess, revealPlan } from "../../../../packages/agentloop-conversation-ui/process.js";
import { installUserMessageFolding } from "../../../../packages/agentloop-conversation-ui/user-message.js";
import { renderHumanLoop as renderInlineHumanLoop, bindHumanLoop } from "../../../../packages/agentloop-conversation-ui/human-loop.js";
import { createAgentPicker } from "./ui/agent-picker.js";
import { createUserSettings } from "./ui/user-settings.js";
import { createBrowserSteerDrafts, createSteerQueueView, renderSteerMessages } from "./ui/steer-queue.js";
import { clearToast, showToast } from "./ui/toast.js";
import { hasIncompleteCompletedPlan, liveProgressForEvent, mergeRuntimeEvents, projectAssistantEvent, replayAssistantEvents } from "./projections/assistant-event-projection.js";
import { conversationMessagesFromTurns } from "./projections/conversation-history.js";
import { commandToolCallIds, executionActivities } from "./projections/execution-detail-projection.js";
import { executionProvenanceParts } from "./projections/execution-provenance.js";
import { artifactPreviewMode, openArtifactPreview, renderBlobPreview, renderMarkdown, renderStructuredPreview, updateArtifactPreviewMarkup } from "@zhujun/agentloop-artifact-preview/browser";
import { isExecutionLogArtifact, isFinalDeliveryArtifact, artifactVerificationLabel } from "./presentation/artifact-display.js";
import { prepareReplyArtifacts } from "./presentation/reply-artifacts.js";
import { assistantMessagePresentation, completedArtifactSummary, terminalAwarePlanStepStatus } from "./presentation/assistant-message-presentation.js";
import { fallbackToolLabel } from "./presentation/tool-label.js";
import { runCacheUsageLabel } from "./presentation/run-cache-usage.js";
import { humanLoopResponseText } from "./presentation/human-loop-response.js";
import { submissionFailureMessage } from "./presentation/submission-failure-message.js";
import { cancellationTarget } from "./state/cancellation-target.js";
import { createConversationState } from "./state/conversation-state.js";
import { createCoalescedUpdater } from "./state/live-update-scheduler.js";
import { persistJson, persistSessions } from "./state/session-persistence.js";
import { createSessionState } from "./state/session-state.js";
import { createRunState, releaseTerminalRun } from "./state/run-state.js";
import { isNearBottom, nextScrollTop } from "./ui/scroll-follow.js";
import { installAutoHideScrollbars } from "./ui/auto-hide-scrollbars.js";
import { autoResizeComposerInput, resetComposerInput, shouldSubmitComposerOnKeydown } from "./ui/composer-input.js";
import { hasSelectedTextWithin } from "./ui/message-selection.js";
import { createClientId } from "./ui/client-id.js";
import { modelSelectionStatus } from "./ui/model-selection-status.js";
import { createModelCatalog } from "./state/model-catalog.js";
import { createModelSelection } from "./state/model-selection.js";
import { observeAssignment } from "./api/assignment-stream.js";
import { createRouterClient, routerProxyPath } from "../shared/api/router-client.js";
import { startClientPresence } from "../shared/api/client-presence.js";

const api = String(globalThis.AGENTLOOP_ROUTER_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");
const publicRouterUrl = String(globalThis.AGENTLOOP_ROUTER_PUBLIC_URL || (api.startsWith("http") ? api : location.origin)).replace(/\/+$/, "");
const $ = (id) => document.getElementById(id);
installUserMessageFolding($("messages"));
const STORAGE_KEY = "agentloop.multi-runtime.sessions.v1";
const AUTH_TOKEN_KEY = "agentloop.multi-runtime.auth-token.v1";
const ACTIVE_USER_KEY = "agentloop.multi-runtime.active-user.v1";
const WORKSPACE_WIDTH_KEY = "agentloop.multi-runtime.artifact-width.v1";
const MAX_PENDING_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const CONVERSATION_PAGE_SIZE = 30;
const ROUTER_STARTUP_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000];
const ARTIFACT_PRODUCING_TOOLS = new Set([
  "computer_write_file",
  "computer_patch_file",
  "computer_run_command",
  "convert_artifact",
  "verify_artifact_acceptance",
]);
const conversationState = createConversationState(CONVERSATION_PAGE_SIZE);
const sessionState = createSessionState({ storage: sessionStorage, authTokenKey: AUTH_TOKEN_KEY, activeUserKey: ACTIVE_USER_KEY });
const runState = createRunState();
let renderedConversationId;
let inlineArtifactPreview;
let inlineArtifactPreviewUrl;
let artifactPanelOpen = false;
let artifactPanelWidth = loadArtifactPanelWidth();
let resizeState;
let selectedAgentId = "general-agent";
let availableAgents = [];
let agentCatalogLoaded = false;
let availableModels = [];
let modelsLoading = false;
const modelSelection = createModelSelection({ storage: localStorage });
const liveUpdates = createCoalescedUpdater({ render: renderPendingLiveAssistantMessages, persist: saveSessions });

const nativeFetch = window.fetch.bind(window);
const routerClient = createRouterClient({ baseUrl: api, fetchImpl: nativeFetch, tokenProvider: () => sessionStorage.getItem(AUTH_TOKEN_KEY) || undefined });
const modelCatalog = createModelCatalog({
  async fetchModels(context) {
    const response = await routerClient.request(`/v1/models?agentId=${encodeURIComponent(context.agentId)}${context.conversationId ? `&conversationId=${encodeURIComponent(context.conversationId)}` : ""}`);
    if (!response.ok) throw new Error(`model_catalog_unavailable:${response.status}`);
    const body = await response.json();
    return Array.isArray(body.models) ? body.models : [];
  },
  onChange({ models, loading, error }) {
    availableModels = models;
    modelsLoading = loading;
    const select = $("model-select");
    select.innerHTML = `<option value="">${loading ? "正在加载模型…" : "请选择模型"}</option>` + models.map((model) => `<option value="${escapeHtml(model.key)}">${escapeHtml(model.displayName || model.key)}</option>`).join("");
    syncModelSelection();
    select.disabled = loading;
    setStatus(error ? `读取模型失败：${error instanceof Error ? error.message : String(error)}` : modelSelectionStatus(models, select.value), error ? "error" : "ok");
  },
});
// Compatibility bridge for the legacy page functions that still call fetch()
// directly. New transport code must use routerClient; this
// bridge keeps the existing DOM workflow authenticated while migration is
// completed incrementally.
window.fetch = (input, init = {}) => {
  const requestUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const path = routerProxyPath(requestUrl, api, location.href);
  if (path === undefined) return nativeFetch(input, init);
  return routerClient.request(path, init);
};

installAutoHideScrollbars();
queueMicrotask(() => void bootstrapAuthenticatedApp().catch(error => { setStatus(`读取助手失败：${error.message}`, "error"); updateComposerControls(); }));
document.querySelectorAll("[data-suggest]").forEach((button) => button.addEventListener("click", () => { $("input").value = button.dataset.suggest || ""; autoResizeComposerInput($("input")); $("input").focus(); }));
const themeButton = $("theme-toggle");
const themeKey = 'agentloop.multi-runtime.theme.v1';
const themes = [{ id: 'light', label: '蓝白' }, { id: 'green', label: '清新绿' }, { id: 'dark', label: '深色' }];
let themeIndex = themes.findIndex(theme => theme.id === localStorage.getItem(themeKey));
if (themeIndex < 0) {
  themeIndex = 0;
  persistJsonTheme('light'); // Retire the old theme without interrupting page startup on full storage.
}
function applyTheme() {
  const current = themes[themeIndex];
  const next = themes[(themeIndex + 1) % themes.length];
  document.documentElement.dataset.theme = current.id;
  const label = `当前主题：${current.label}；点击切换到${next.label}`;
  themeButton.title = label;
  themeButton.setAttribute('aria-label', label);
}
applyTheme();
themeButton.addEventListener('click', () => {
  themeIndex = (themeIndex + 1) % themes.length;
  persistJsonTheme(themes[themeIndex].id);
  applyTheme();
});
function persistJsonTheme(value) { try { localStorage.setItem(themeKey, value); return true; } catch { return false; } }
const userSettings = createUserSettings({
  trigger: $("user-settings-trigger"), mobileTrigger: $("user-settings-mobile-trigger"), getUser: () => sessionState.user, client: routerClient,
  onUserChange: user => { sessionState.setUser(user); renderIdentity(user); },
  theme: { current: () => themes[themeIndex].id, choose: id => {
    const index = themes.findIndex(item => item.id === id); if (index < 0) return false;
    themeIndex = index; applyTheme(); return persistJsonTheme(id);
  } },
  onPasswordChanged: () => { sessionState.clearIdentity(); location.replace('/login?password=changed'); },
});
$("new-chat").addEventListener("click", () => { conversationState.activeId = newConversation().id; resetArtifactWorkspace(); updateComposerControls(); render(); $("input").focus(); });
$("composer").addEventListener("submit", (event) => { event.preventDefault(); void runComposerAction(); });
$("submit").addEventListener("click", () => void runComposerAction());
$("model-select").addEventListener("change", () => {
  modelSelection.choose($("model-select").value, modelCatalogContext());
  setStatus(modelSelectionStatus(availableModels, $("model-select").value), "ok");
});
document.addEventListener("selectionchange", () => { if (window.getSelection()?.isCollapsed) { for (const message of activeConversation()?.messages || []) if (message.role === "assistant") runState.pendingLiveAssistantIds.add(message.id); liveUpdates.request(); } });
$("messages").addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy-message]") : null;
  if (!(button instanceof HTMLButtonElement)) return;
  const message = activeConversation()?.messages?.find((item) => item.id === button.dataset.copyMessage);
  if (message) void copyConversationMessage(message, button);
});
$("upload-file").addEventListener("click", () => $("attachment").click());
$("attachment").addEventListener("change", () => void uploadAttachments($("attachment").files));
$("workspace-resizer").addEventListener("pointerdown", beginWorkspaceResize);
$("workspace-resizer").addEventListener("keydown", handleWorkspaceResizeKeydown);
$("workspace-resizer").addEventListener("dblclick", resetArtifactPanelWidth);
$("artifact-panel-close").addEventListener("click", () => { resetArtifactWorkspace(); render(); });
$("artifact-download").addEventListener("click", () => {
  const conversation = activeConversation();
  const assistant = (conversation?.messages || []).find((message) => message.role === "assistant" && message.id === inlineArtifactPreview?.assistantId);
  if (assistant && inlineArtifactPreview?.artifactId) void downloadArtifact(inlineArtifactPreview.artifactId, assistant.id);
});
$("artifact-fullscreen").addEventListener("click", () => void openSelectedArtifactFullscreen());
$("input").addEventListener("keydown", (event) => {
  if (shouldSubmitComposerOnKeydown(event)) { event.preventDefault(); void runComposerAction(); }
});
$("input").addEventListener("input", () => autoResizeComposerInput($("input")));
$("auth-logout").addEventListener("click", () => void logoutUser());
window.addEventListener("focus", reconcileRunsAfterPageReturn);
window.addEventListener("online", reconcileRunsAfterPageReturn);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") reconcileRunsAfterPageReturn();
});

function reconcileRunsAfterPageReturn() {
  void reconcilePersistedRuns();
  if (sessionState.authToken) void loadModels();
}

function newConversation() {
  const conversation = { id: createClientId(), agentId: selectedAgentId, title: "新对话", createdAt: Date.now(), updatedAt: Date.now(), messages: [], pendingAttachments: [], historySource: "draft" };
  conversationState.sessions.unshift(conversation);
  saveSessions();
  return conversation;
}

function activeConversation() { return conversationState.sessions.find((item) => item.id === conversationState.activeId) ?? conversationState.sessions[0]; }
function saveSessions() { if (sessionState.user) persistSessions(localStorage, conversationState.sessions, sessionKey(sessionState.user.id)); }
function loadSessions(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(value)) return [];
    return value.map((conversation) => {
      if (conversation === null || typeof conversation !== "object" || !Array.isArray(conversation.messages)) return conversation;
      return {
        ...conversation,
        // Browser snapshots are not proof that this Router owns the
        // conversation. A database migration may intentionally leave them
        // behind until the user discards the local recovery record.
        historySource: "browser_recovery",
        messages: conversation.messages.map((message) => message?.role === "assistant" && Array.isArray(message.events)
          ? { ...message, events: mergeRuntimeEvents([], message.events) }
          : message),
      };
    });
  } catch {
    return [];
  }
}
function sessionKey(userId) { return `${STORAGE_KEY}.${encodeURIComponent(userId)}`; }

const agentPicker = createAgentPicker({ root: $("agent-workspace"), select: $("agent-select"), onError: error => setStatus(`切换助手失败：${error.message}`, "error"), onSelect: async agentId => {
  if (!availableAgents.some(agent => agent.agentId === agentId)) return;
  const previous = activeConversation();
  if (previous) previous.agentDraft = $("input").value;
  selectedAgentId = agentId;
  const target = conversationState.sessions.find(item => (item.agentId || "general-agent") === selectedAgentId);
  conversationState.activeId = target?.id || newConversation().id;
  $("input").value = activeConversation()?.agentDraft || ""; autoResizeComposerInput($("input")); resetArtifactWorkspace(); updateComposerControls();
  agentPicker.welcome(availableAgents.find(agent => agent.agentId === selectedAgentId)); render();
  await selectConversation(conversationState.activeId); await loadModels();
} });
async function loadAgents() {
  const response = await routerClient.request("/v1/agents");
  if (!response.ok) throw new Error(`agent_catalog_unavailable:${response.status}`);
  const body = await response.json(); availableAgents = Array.isArray(body.agents) ? body.agents : [];
  agentCatalogLoaded = true;
  if (!availableAgents.some(agent => agent.agentId === selectedAgentId)) selectedAgentId = availableAgents[0]?.agentId || "";
  agentPicker.update(availableAgents, selectedAgentId);
  agentPicker.welcome(availableAgents.find(agent => agent.agentId === selectedAgentId));
  if (!availableAgents.length) {
    $("empty-state").querySelector("h2").textContent = "还没有可用的助手";
    $("empty-state").querySelector(".empty-sub").textContent = "请联系管理员为你的账号开通助手权限。";
    $("empty-state").querySelector(".suggestions").hidden = true;
    $("input").disabled = true;
  }
}
async function bootstrapAuthenticatedApp() {
  if (!(await restoreIdentitySession())) return;
  userSettings.identityReady();
  startClientPresence(value => routerClient.postJson("/v1/auth/presence", value, { signal: AbortSignal.timeout(10_000) }));
  render();
  await loadAgents();
  await Promise.all([loadModels(), loadConversationPage(true)]);
}

async function restoreIdentitySession() {
  if (!sessionState.authToken) { redirectToLogin(); return false; }
  try {
    const response = await routerClient.request("/v1/auth/me");
    if (response.status === 401) { clearAuthState(); return false; }
    if (!response.ok) throw new Error(`router_unavailable:${response.status}`);
    applyAuthenticatedIdentity(await response.json());
    return true;
  } catch (error) {
    // A Router restart must not erase a valid browser session or masquerade as
    // an authentication failure. Keep the cached, user-scoped UI available
    // and surface the infrastructure state explicitly.
    const userId = sessionStorage.getItem(ACTIVE_USER_KEY);
    if (!userId) { redirectToLogin(); return false; }
    sessionState.setUser({ id: userId, email: "已登录（Router 暂不可达）" });
    conversationState.recovered = sortSessions(loadSessions(sessionKey(userId)));
    conversationState.sessions = [...conversationState.recovered];
    conversationState.activeId = conversationState.sessions[0]?.id;
    $("identity-label").textContent = sessionState.user.email;
    setTimeout(() => setStatus(`Router 暂不可达：${error instanceof Error ? error.message : String(error)}`, "error"));
    return true;
  }
}

function applyAuthenticatedIdentity(value) {
  const user = value.user; const tenant = value.tenant;
  if (!user || typeof user.id !== "string" || typeof user.email !== "string" || !tenant || typeof tenant.id !== "string") throw new Error("identity_response_invalid");
  if (sessionState.user?.id !== user.id) {
    conversationState.clear();
  }
  sessionState.setUser(user);
  $("user-id").value = user.id; $("tenant-id").value = tenant.id; renderIdentity(user);
  sessionStorage.setItem(ACTIVE_USER_KEY, user.id);
  conversationState.recovered = sortSessions(loadSessions(sessionKey(user.id)));
}
function renderIdentity(user) {
  const name = user.displayName || user.email;
  $("identity-label").textContent = name;
  $("identity-avatar").textContent = name.slice(0, 1).toUpperCase();
  $("user-settings-mobile-trigger").textContent = name.slice(0, 1).toUpperCase();
  $("user-settings-mobile-trigger").title = `${name} · 个人设置`;
  $("user-settings-trigger").title = `${name} · 个人设置`;
}

function clearAuthState() {
  sessionState.clearIdentity(); conversationState.clear();
  $("user-id").value = ""; $("tenant-id").value = ""; $("identity-label").textContent = "";
  redirectToLogin();
}

async function logoutUser() { try { await routerClient.request("/v1/auth/logout", { method: "POST" }); } catch {} clearAuthState(); }

function retiredDeviceConversation(conversation = activeConversation()) {
  return ["local", "strict_local"].includes(conversation?.executionLocation)
    || (conversation?.messages || []).some(message => ["local", "strict_local"].includes(message.executionLocation));
}
function updateComposerControls() {
  const retired = retiredDeviceConversation();
  const unavailable = agentCatalogLoaded && !availableAgents.some(agent => agent.agentId === selectedAgentId);
  const blocked = retired || unavailable;
  $("input").disabled = blocked;
  if (retired) setStatus("旧本机会话已停止接入，请使用 Desktop；云端任务请新建会话", "error");
  else if (unavailable) setStatus("暂无可用助手，请联系管理员开通权限", "error");
  void modelCatalog.load(modelCatalogContext());
  syncModelSelection();
}
function runtimeDisplayNameFor(runtimeId) { return runtimeId; }

function redirectToLogin() {
  if (location.pathname === "/login" || location.pathname === "/register") return;
  const next = `${location.pathname}${location.search}${location.hash}`;
  location.replace(`/login?next=${encodeURIComponent(next)}`);
}

function loadArtifactPanelWidth() {
  const stored = Number(localStorage.getItem(WORKSPACE_WIDTH_KEY));
  return Number.isFinite(stored) ? stored : 360;
}

function artifactPanelWidthBounds() {
  const workspace = $("workspace");
  const available = workspace?.getBoundingClientRect().width || window.innerWidth;
  return { min: 300, max: Math.max(420, Math.min(720, available * 0.62)), leftMin: 460 };
}

function clampArtifactPanelWidth(value) {
  const bounds = artifactPanelWidthBounds();
  const maxByLeft = Math.max(bounds.min, (($("workspace")?.getBoundingClientRect().width || window.innerWidth) - bounds.leftMin - 12));
  return Math.round(Math.min(Math.max(value, bounds.min), Math.min(bounds.max, maxByLeft)));
}

function applyArtifactPanelWidth() {
  artifactPanelWidth = clampArtifactPanelWidth(artifactPanelWidth);
  $("workspace")?.style.setProperty("--artifact-width", `${artifactPanelWidth}px`);
  const resizer = $("workspace-resizer");
  resizer?.setAttribute("aria-valuenow", String(artifactPanelWidth));
}

function beginWorkspaceResize(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  artifactPanelWidth = clampArtifactPanelWidth(artifactPanelWidth);
  resizeState = { startX: event.clientX, startWidth: artifactPanelWidth };
  document.body.classList.add("workspace-resizing");
  document.addEventListener("pointermove", updateWorkspaceResize);
  document.addEventListener("pointerup", finishWorkspaceResize, { once: true });
  document.addEventListener("pointercancel", finishWorkspaceResize, { once: true });
}

function updateWorkspaceResize(event) {
  if (!resizeState) return;
  artifactPanelWidth = clampArtifactPanelWidth(resizeState.startWidth + resizeState.startX - event.clientX);
  applyArtifactPanelWidth();
}

function finishWorkspaceResize() {
  if (!resizeState) return;
  resizeState = undefined;
  document.body.classList.remove("workspace-resizing");
  document.removeEventListener("pointermove", updateWorkspaceResize);
  persistJson(localStorage, WORKSPACE_WIDTH_KEY, artifactPanelWidth);
  render();
}

function handleWorkspaceResizeKeydown(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const bounds = artifactPanelWidthBounds();
  artifactPanelWidth = event.key === "Home" ? bounds.max : event.key === "End" ? bounds.min : artifactPanelWidth + (event.key === "ArrowLeft" ? 24 : -24);
  applyArtifactPanelWidth();
  persistJson(localStorage, WORKSPACE_WIDTH_KEY, artifactPanelWidth);
  render();
}

function resetArtifactPanelWidth() {
  artifactPanelWidth = 360;
  applyArtifactPanelWidth();
  persistJson(localStorage, WORKSPACE_WIDTH_KEY, artifactPanelWidth);
  render();
}

async function loadConversationPage(reset = false) {
  if (conversationState.loadingMore || (!reset && !conversationState.hasMore)) return;
  if (!sessionState.user || !sessionState.authToken) return;
  const tenantId = $("tenant-id").value.trim();
  const userId = $("user-id").value.trim();
  if (!tenantId || !userId) return;
  const offset = reset ? 0 : conversationState.nextOffset;
  conversationState.loadingMore = true;
  render();
  try {
    const response = await fetchWithRouterStartupRetry(`/v1/conversations?limit=${CONVERSATION_PAGE_SIZE}&offset=${offset}`, {
      headers: { "x-tenant-id": tenantId, "x-user-id": userId },
    }, reset);
    const body = await response.json().catch(() => undefined);
    if (!response.ok || !Array.isArray(body?.conversations)) throw new Error(body?.error || `HTTP ${response.status}`);
    mergeConversationSummaries(body.conversations, reset);
    if (reset) conversationState.visibleLimit = CONVERSATION_PAGE_SIZE;
    else conversationState.visibleLimit += CONVERSATION_PAGE_SIZE;
    conversationState.hasMore = body.hasMore === true;
    conversationState.nextOffset = Number.isSafeInteger(body.nextOffset) ? body.nextOffset : offset + body.conversations.length;
    conversationState.activeId = conversationState.sessions.find(item => (item.agentId || "general-agent") === selectedAgentId)?.id ?? newConversation().id;
    // A successful Router read makes its conversation index authoritative.
    // Persist the reconciled cache now, so conversations from a previous Router
    // database cannot return after the next browser refresh.
    saveSessions();
    if (reset) {
      // Browser snapshots are only an offline recovery aid. Once the Router is
      // reachable, refresh the active conversation so every persisted reply
      // is rebound to its authoritative Assignment artifacts.
      await selectConversation(conversationState.activeId);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (reset && conversationState.sessions.length === 0) {
      conversationState.sessions = [...conversationState.recovered];
      conversationState.activeId = conversationState.sessions[0]?.id ?? newConversation().id;
    }
    // A visible cached list must not hide that it was not refreshed from the
    // authoritative Router. Without this signal, its delete affordances look
    // like live data even though they cannot be reconciled with the current DB.
    setStatus(reset ? `会话列表加载失败，正在显示本地恢复缓存：${detail}` : `加载更多对话失败：${detail}`, "error");
  } finally {
    conversationState.loadingMore = false;
    render();
  }
}

async function fetchWithRouterStartupRetry(url, init = {}, retryStartupFailure = false) {
  let lastError;
  const delays = retryStartupFailure ? ROUTER_STARTUP_RETRY_DELAYS_MS : [];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const response = await routerClient.request(url, init);
      if (!retryStartupFailure || !isRouterStartupFailure(response)) return response;
      lastError = new Error(`router_unavailable:${response.status}`);
    } catch (error) {
      if (!retryStartupFailure || !isNetworkFailure(error)) throw error;
      lastError = error;
    }
    if (attempt < delays.length) await new Promise((resolveDelay) => setTimeout(resolveDelay, delays[attempt]));
  }
  throw lastError ?? new Error("router_unavailable");
}

function isRouterStartupFailure(response) {
  return response.status === 502 || response.status === 503 || response.status === 504;
}

function isNetworkFailure(error) {
  return error instanceof TypeError || (error instanceof Error && /fetch failed|network|ECONNREFUSED|socket/i.test(error.message));
}

function mergeConversationSummaries(summaries, reset = false, state = conversationStateForEvaluation()) {
  const coordination = runtimeCoordinationState();
  const byId = new Map([...state.recovered, ...state.sessions].map((conversation) => [conversation.id, conversation]));
  // A Router database can be deliberately replaced during migration.  Browser
  // snapshots are recovery-only and must not resurrect a deleted or old-DB
  // Router conversation after the current Router has answered successfully.
  // Retain only unsent drafts and explicit Local Runtime conversations, whose
  // owning data plane is not the Router.
  const nextSessions = reset ? state.sessions.filter(isLocalOnlyOrDraftConversation) : state.sessions;
  if (reset) {
    for (const recovered of state.recovered) {
      if (isLocalOnlyOrDraftConversation(recovered) && !nextSessions.some((conversation) => conversation.id === recovered.id)) {
        nextSessions.push(recovered);
      }
    }
  }
  for (const summary of summaries) {
    if (!summary || typeof summary.id !== "string") continue;
    const existing = byId.get(summary.id);
    if (existing) {
      existing.title = existing.title && existing.title !== "新对话" ? existing.title : String(summary.title || "新对话");
      existing.createdAt = finiteNumber(existing.createdAt, summary.createdAt);
      // Server activity time is authoritative, including downward corrections
      // after a stale observation polluted browser cache ordering.
      existing.updatedAt = coordination.activeByConversation.has(existing.id)
        ? Math.max(finiteNumber(existing.updatedAt, 0), finiteNumber(summary.updatedAt, 0))
        : finiteNumber(summary.updatedAt, existing.updatedAt);
      existing.runCount = finiteNumber(summary.runCount, existing.runCount);
      existing.lastStatus = typeof summary.lastStatus === "string" ? summary.lastStatus : existing.lastStatus;
      existing.agentId = summary.agentId || "general-agent";
      existing.releaseId = summary.releaseId;
      existing.historySource = "router";
      if (typeof summary.executionLocation === "string") {
        existing.executionLocation = summary.executionLocation;
        if (typeof summary.boundRuntimeId === "string") existing.boundRuntimeId = summary.boundRuntimeId;
        else delete existing.boundRuntimeId;
      } else {
        delete existing.boundRuntimeId;
        delete existing.executionLocation;
      }
      if (reset) existing.historyLoaded = false;
      if (!nextSessions.some((conversation) => conversation.id === existing.id)) nextSessions.push(existing);
      continue;
    }
    const conversation = {
      id: summary.id,
      agentId: summary.agentId || "general-agent", releaseId: summary.releaseId,
      title: String(summary.title || "新对话"),
      createdAt: finiteNumber(summary.createdAt, Date.now()),
      updatedAt: finiteNumber(summary.updatedAt, 0),
      runCount: finiteNumber(summary.runCount, 0),
      lastStatus: typeof summary.lastStatus === "string" ? summary.lastStatus : undefined,
      historySource: "router",
      ...(typeof summary.boundRuntimeId === "string" ? { boundRuntimeId: summary.boundRuntimeId } : {}),
      ...(typeof summary.executionLocation === "string" ? { executionLocation: summary.executionLocation } : {}),
      messages: [],
      pendingAttachments: [],
      historyLoaded: false,
    };
    nextSessions.push(conversation);
    byId.set(conversation.id, conversation);
  }
  state.sessions.splice(0, state.sessions.length, ...sortSessions(nextSessions));
}

function isLocalOnlyOrDraftConversation(conversation) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  if (messages.length === 0) return true;
  return messages.some((message) => message?.role === "assistant" && typeof message.localRunId === "string" && message.localRunId.length > 0);
}

// Keeping the projection function independently evaluable is useful for the
// browser recovery tests and for future workers that do not own the page
// singleton. The production path always resolves to conversationState.
function conversationStateForEvaluation() {
  if (typeof conversationState !== "undefined") return conversationState;
  if (typeof sessions !== "undefined" && typeof recoveredSessions !== "undefined") return { sessions, recovered: recoveredSessions };
  throw new Error("conversation_state_unavailable");
}

function runtimeCoordinationState() {
  if (typeof runState !== "undefined") return runState;
  return {
    activeByConversation: typeof activeRunsByConversation !== "undefined" ? activeRunsByConversation : new Map(),
    pendingLiveAssistantIds: typeof pendingLiveAssistantIds !== "undefined" ? pendingLiveAssistantIds : new Set(),
  };
}

function sortSessions(values) {
  return [...values].sort((left, right) => finiteNumber(right?.updatedAt, 0) - finiteNumber(left?.updatedAt, 0) || String(right?.id || "").localeCompare(String(left?.id || "")));
}

function finiteNumber(value, fallback) { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }

async function selectConversation(conversationId) {
  const conversation = conversationState.sessions.find((item) => item.id === conversationId);
  if (!conversation) return;
  resetArtifactWorkspace();
  conversationState.activeId = conversation.id;
  updateComposerControls();
  render();
  void reconcilePersistedRuns();
  if (conversation.historyLoaded === true || conversation.historyLoading === true) return;
  if (conversation.historyLoaded !== false && conversation.messages.length > 0) return;
  if (finiteNumber(conversation.runCount, 0) === 0) { conversation.historyLoaded = true; return; }
  await modelCatalog.load(modelCatalogContext());
  const tenantId = $("tenant-id").value.trim();
  const userId = $("user-id").value.trim();
  if (!tenantId || !userId) return;
  conversation.historyLoading = true;
  setStatus("正在加载会话内容", "running");
  render();
  try {
    const response = await routerClient.request(`/v1/conversations/${encodeURIComponent(conversation.id)}`, {
      headers: { "x-tenant-id": tenantId, "x-user-id": userId },
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok || !Array.isArray(body?.turns)) throw new Error(body?.error || `HTTP ${response.status}`);
    conversation.messages = conversationMessagesFromTurns(body.turns, availableModels);
    updateComposerControls();
    render();
    const assistants = conversation.messages
      .filter((message) => message.role === "assistant" && typeof message.assignmentId === "string");
    // Conversation history stores the durable turn/result index, while the
    // assignment artifact endpoint owns downloadable artifact identities.
    // Rehydrate every historical assistant turn so a final artifact remains
    // attached to the reply that delivered it after reload or another device
    // opens the conversation. Every turn also restores its ordered process.
    await Promise.allSettled(assistants.map((assistant) => hydratePersistedAssistant(assistant, tenantId, userId)));
    syncModelSelection();
    const selected = selectedAssistantMessage(conversation);
    if (selected?.assignmentId) {
      conversation.selectedAssistantId = selected.id;
      await hydrateCommandEvidence(selected, tenantId, userId);
      runState.hydratedDetailAssignmentIds.add(selected.assignmentId);
    }
    conversation.historyLoaded = true;
    for (const message of conversation.messages) {
      if (message.role === "assistant" && message.status === "running" && message.assignmentId) resumeAssignmentObservation(conversation, message, tenantId, userId);
    }
    saveSessions();
    setStatus("会话内容已加载", "ok");
  } catch (error) {
    setStatus(`加载会话内容失败：${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    conversation.historyLoading = false;
    render();
  }
}

function resetArtifactWorkspace() {
  artifactPanelOpen = false;
  inlineArtifactPreview = undefined;
  if (inlineArtifactPreviewUrl) {
    URL.revokeObjectURL(inlineArtifactPreviewUrl);
    inlineArtifactPreviewUrl = undefined;
  }
}

async function hydratePersistedAssistant(assistant, tenantId, userId, includeCommandEvidence = false) {
  let runLoaded = false; let recoveredRun;
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assistant.assignmentId)}`, {
      headers: { "x-tenant-id": tenantId, "x-user-id": userId },
    });
    if (response.ok) {
      const body = await response.json();
      runLoaded = body?.run !== undefined;
      recoveredRun = body?.run;
      applyRecoveredRunState(assistant, recoveredRun);
    }
  } catch {}
  await refreshRounds(assistant.assignmentId, assistant, tenantId, userId);
  try { assistant.inputMessages = await steerRequest(assistant.assignmentId); } catch { /* Offline Runtime retains the last persisted projection. */ }
  const eventsLoaded = await replayPersistedRunEvents(assistant, tenantId, userId);
  if (!runLoaded && !eventsLoaded) throw new Error("无法读取该轮的 Runtime Run");
  if (recoveredRun) applyRecoveredRunState(assistant, recoveredRun);
  // Artifact projection is independent from terminal Run status: a generated
  // product must survive reconnects and remain retained until terminal display.
  await refreshArtifacts(assistant.assignmentId, assistant, tenantId, userId);
  if (assistant.status === "running") await refreshHumanLoop(assistant.assignmentId, assistant, tenantId, userId);
  if (includeCommandEvidence) await hydrateCommandEvidence(assistant, tenantId, userId);
}

function reconcilePersistedRuns() {
  const coordination = runtimeCoordinationState();
  if (coordination.persistedReconciliation) return coordination.persistedReconciliation;
  const reconciliation = reconcilePersistedRunsNow().finally(() => {
    if (coordination.persistedReconciliation === reconciliation) coordination.persistedReconciliation = undefined;
  });
  coordination.persistedReconciliation = reconciliation;
  return reconciliation;
}

async function reconcilePersistedRunsNow() {
  const tenantId = $("tenant-id").value.trim();
  const userId = $("user-id").value.trim();
  if (!tenantId || !userId) return;
  const coordination = runtimeCoordinationState();
  let changed = false;
  await Promise.all(conversationState.sessions.flatMap((conversation) => (conversation.messages || []).map(async (message) => {
    if (message?.role !== "assistant" || typeof message.assignmentId !== "string") return;
    const confirmedTerminal = (message.events || []).some((event) => ["run.completed", "run.failed", "run.cancelled"].includes(event.type));
    if (message.status !== "running" && !(message.status === "failed" && !confirmedTerminal) && !hasIncompleteCompletedPlan(message)) return;
    try {
      const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(message.assignmentId)}`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
      if (response.ok) {
        const body = await response.json();
        if (applyRecoveredRunState(message, body?.run)) changed = true;
      }
      if (await replayPersistedRunEvents(message, tenantId, userId)) changed = true;
    } catch {}
    if (["completed", "failed", "cancelled"].includes(message.status)) {
      const activeRun = coordination.activeByConversation.get(conversation.id);
      if (activeRun?.assignmentId === message.assignmentId) {
        activeRun.abortController?.abort();
        coordination.activeByConversation.delete(conversation.id);
        changed = true;
      }
      return;
    }
    if (message.status !== "running") return;
    if (await refreshHumanLoop(message.assignmentId, message, tenantId, userId)) changed = true;
    if (!coordination.activeByConversation.has(conversation.id)) resumeAssignmentObservation(conversation, message, tenantId, userId);
  })));
  if (changed) { saveSessions(); render(); }
}

function applyRecoveredRunState(assistant, run) {
  const usageChanged = run?.usage && typeof run.usage === "object" && !Array.isArray(run.usage)
    && JSON.stringify(assistant.usage) !== JSON.stringify(run.usage);
  if (usageChanged) assistant.usage = run.usage;
  if (typeof run?.remoteRunId === "string") assistant.remoteRunId = run.remoteRunId;
  const modelChanged = typeof run?.modelKey === "string" && run.modelKey.trim().length > 0 && assistant.modelKey !== run.modelKey;
  if (modelChanged) assistant.modelKey = run.modelKey;
  const modelDisplayNameChanged = typeof run?.modelDisplayName === "string" && run.modelDisplayName.trim().length > 0 && assistant.modelDisplayName !== run.modelDisplayName;
  if (modelDisplayNameChanged) assistant.modelDisplayName = run.modelDisplayName;
  if (run?.status === "running") {
    if ((assistant.events || []).some((event) => ["run.completed", "run.failed", "run.cancelled"].includes(event.type))) return Boolean(modelChanged || modelDisplayNameChanged || usageChanged);
    if (assistant.status === "failed") {
      // Repair old browser caches that recorded a transport error as a Run failure.
      assistant.status = "running"; assistant.error = undefined; assistant.text = ""; assistant.completedAt = undefined;
      return true;
    }
    return Boolean(modelChanged || modelDisplayNameChanged || usageChanged);
  }
  if (!run || !["completed", "failed", "cancelled"].includes(run.status)) return false;
  if (assistant.status === "running") assistant.processOpen = false;
  assistant.status = run.status;
  assistant.connection = undefined;
  assistant.error = undefined;
  if (run.status === "completed" && typeof run.output === "string") assistant.text = run.output;
  if (run.status === "failed") {
    assistant.error = recoveredFailureMessage(run) || assistant.error || "暂时还无法给出可靠结果。";
    // Failed Runs can carry a Runtime-authored final report. It is not a
    // successful answer, but it is the user-facing terminal summary and must
    // survive browser reload just like the live terminal event projection.
    assistant.partialText = typeof run.output === "string" && run.output.trim()
      ? run.output
      : typeof run.partialOutput === "string" && run.partialOutput.trim()
        ? run.partialOutput
        : undefined;
    assistant.text = "";
  }
  assistant.reasoning = "";
  assistant.recovery = undefined;
  if (run.checkpoint?.id) assistant.checkpoint = { ...run.checkpoint, status: run.checkpoint.childRunId ? "started" : "available" };
  assistant.humanLoop = undefined;
  completeAssistantMessage(assistant, { createdAt: run.finishedAt });
  return true;
}

function recoveredFailureMessage(run) {
  switch (run?.errorCode) {
    case "RUN_LIMIT_EXCEEDED":
      return "已到本轮处理上限，当前进展以处理说明为准。";
    case "STEP_NOT_COMPLETED":
      return "当前结果还有需要确认的内容。";
    case "ASSESSMENT_ERROR":
      return "当前结果还有需要确认的内容。";
    case "MODEL_ERROR":
      return "暂时无法获得可靠的模型响应。";
    case "TOOL_EXECUTION_ERROR":
      return "当前操作遇到限制，具体情况以处理说明为准。";
    case "TOOL_POLICY_DENIED":
    case "FORBIDDEN":
      return "当前内容需要更多权限才能继续处理。";
    default:
      return "暂时还无法给出可靠结果。";
  }
}

async function replayPersistedRunEvents(assistant, tenantId, userId) {
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assistant.assignmentId)}/events?afterSeq=0`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
    if (!response.ok) return false;
    const body = await response.json();
    if (!Array.isArray(body.events)) return false;
    const events = mergeDetailEvents([], body.events);
    const terminal = replayAssistantEvents(assistant, events);
    setVolatile(assistant, "detailEvents", mergeDetailEvents(assistant.detailEvents, events));
    if (terminal) completeAssistantMessage(assistant, events.filter(event => ["run.completed", "run.failed", "run.cancelled"].includes(event.type)).at(-1));
    return true;
  } catch { return false; }
}

async function hydrateCommandEvidence(assistant, tenantId, userId) {
  if (!assistant?.assignmentId) return;
  const events = assistant.detailEvents || assistant.events || [];
  const evidence = {};
  await Promise.all(commandToolCallIds(events).map(async (toolCallId) => {
    const base = `${api}/v1/assignments/${encodeURIComponent(assistant.assignmentId)}`;
    const headers = { "x-tenant-id": tenantId, "x-user-id": userId };
    const [argumentsResult, stdoutResult, stderrResult] = await Promise.allSettled([
      fetch(`${base}/tool-arguments/${encodeURIComponent(toolCallId)}`, { headers }).then(readJsonResponse),
      fetch(`${base}/commands/${encodeURIComponent(toolCallId)}/stdout`, { headers }).then(readJsonResponse),
      fetch(`${base}/commands/${encodeURIComponent(toolCallId)}/stderr`, { headers }).then(readJsonResponse),
    ]);
    evidence[toolCallId] = {
      ...(argumentsResult.status === "fulfilled" && recordValue(argumentsResult.value?.arguments?.arguments) ? { arguments: argumentsResult.value.arguments.arguments } : {}),
      ...(stdoutResult.status === "fulfilled" && typeof stdoutResult.value?.output?.content === "string" ? { stdout: stdoutResult.value.output.content } : {}),
      ...(stderrResult.status === "fulfilled" && typeof stderrResult.value?.output?.content === "string" ? { stderr: stderrResult.value.output.content } : {}),
    };
  }));
  setVolatile(assistant, "commandEvidence", evidence);
}

async function readJsonResponse(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
  return body;
}

function setVolatile(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false });
}

function mergeDetailEvents(currentEvents, incomingEvents) {
  const bySequence = new Map();
  for (const event of [...(currentEvents || []), ...(incomingEvents || [])]) {
    if (event && Number.isSafeInteger(event.seq)) bySequence.set(event.seq, event);
  }
  return [...bySequence.values()].sort((left, right) => left.seq - right.seq);
}

function modelCatalogContext() {
  const conversation = activeConversation();
  const conversationId = conversation?.historySource === "router" ? conversation.id : undefined;
  return { local: false, userId: sessionState.user?.id, agentId: selectedAgentId, conversationId,
    key: JSON.stringify([sessionState.user?.id, "cloud", selectedAgentId, Boolean(sessionState.authToken), conversationId]) };
}

function syncModelSelection() {
  $("model-select").value = modelSelection.resolve({
    conversation: activeConversation(),
    context: modelCatalogContext(),
    models: availableModels,
    loading: modelsLoading,
  });
}

async function loadModels() {
  await modelCatalog.load(modelCatalogContext(), { force: true });
}

let steerQueue, steerScope;
function steerTarget(conversation) {
  return [...(conversation?.messages || [])].reverse().find(message => message.role === "assistant" && message.status === "running" && message.assignmentId);
}
function steerRunKey(message) { return message?.assignmentId; }
async function steerRequest(key, input) {
  const path = `/v1/assignments/${encodeURIComponent(key)}/messages`;
  const init = { ...(input === undefined ? {} : { method: "POST", body: JSON.stringify(input) }),
    headers: { "content-type": "application/json", "x-tenant-id": $("tenant-id").value.trim(), "x-user-id": $("user-id").value.trim() } };
  const response = await fetch(`${api}${path}`, init);
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error || "Steer 请求失败"), { status: response.status });
  return input === undefined ? body.messages : body.message;
}
function renderSteerQueue(conversation) {
  if (!conversation || !$("user-id").value) return;
  let container = $("steer-queue");
  if (!container) { container = document.createElement("div"); container.id = "steer-queue"; container.className = "steer-queue"; container.setAttribute("aria-label", "待处理消息"); $("composer").querySelector(".composer-box").before(container); }
  const scope = [$("tenant-id").value, $("user-id").value, conversation.id];
  if (JSON.stringify(scope) !== steerScope || !steerQueue) {
    steerQueue?.dispose();
    let nextQueue;
    try {
      nextQueue = createSteerQueueView({ container, drafts: createBrowserSteerDrafts(scope), getRunId: () => steerRunKey(steerTarget(conversation)),
        submit: (key, input) => steerRequest(key, input), read: key => steerRequest(key),
        onAccepted: (messages, key) => { const assistant = conversation.messages.find(message => message.role === "assistant" && (message.assignmentId === key || steerRunKey(message) === key));
          if (assistant) assistant.inputMessages = [...(assistant.inputMessages || []).filter(item => !messages.some(next => next.id === item.id)), ...messages].sort((a, b) => a.seq - b.seq);
          saveSessions(); render(); },
        onMoveToComposer: text => { $("input").value = text; autoResizeComposerInput($("input")); $("input").focus(); },
        onError: error => setStatus(`Steer 未确认：${error.message}。消息保留在队列中。`, "error"),
      });
    } catch (error) {
      // Draft storage is independent of task admission. Keep the scope
      // uncommitted so the next render can retry instead of dereferencing a
      // half-created queue. Never discard persisted drafts to make it work.
      steerQueue = undefined;
      steerScope = undefined;
      container.hidden = false;
      container.textContent = `待处理消息暂不可用：${error.message}。可正常发送新任务；队列草稿未删除。`;
      return;
    }
    steerQueue = nextQueue;
    steerScope = JSON.stringify(scope);
  } else steerQueue.render();
}

async function submit() {
  const input = $("input").value.trim();
  const conversation = activeConversation();
  if (!input || !conversation) return;
  if (agentCatalogLoaded && !availableAgents.some(agent => agent.agentId === (conversation.agentId || "general-agent"))) { setStatus("当前助手不可用，请联系管理员确认权限", "error"); return; }
  if (retiredDeviceConversation(conversation)) { setStatus("旧本机会话已停止接入，请使用 Desktop 或新建云端会话", "error"); return; }
  const modelContext = modelCatalogContext();
  void modelCatalog.load(modelContext);
  const requestedModelKey = $("model-select").value;
  if (!modelCatalog.accepts(modelContext, requestedModelKey)) { setStatus("请选择模型后再发送", "error"); $("model-select").focus(); return; }
  if (runState.activeByConversation.has(conversation.id) || conversation.messages.some((message) => message.role === "assistant" && message.status === "running" && message.assignmentId)) { setStatus("当前会话仍在发起或执行；请等待或点击停止", "error"); return; }
  if (uploadCount(conversation.id) > 0) { setStatus("文件仍在上传，请稍候再发送", "error"); return; }
  const tenantId = $("tenant-id").value.trim();
  const ownerUserId = $("user-id").value.trim();
  if (!sessionState.user || !tenantId || !ownerUserId) { setStatus("请先登录", "error"); return; }
  const attachments = pendingAttachments(conversation);
  const activeRun = { assignmentId: null, abortController: null, submitAbortController: new AbortController(), submitTimedOut: false, submitTimeout: null, assistant: null };
  runState.activeByConversation.set(conversation.id, activeRun);
  conversation.pendingAttachments = [];
  const submittedAt = Date.now();
  const userMessage = { id: createClientId(), role: "user", text: input, attachments, createdAt: submittedAt };
  const assistantMessage = {
    id: createClientId(), role: "assistant", text: "", reasoning: "", status: "running", events: [], plan: [], rounds: [], createdAt: submittedAt,
    executionLocation: "cloud",
    requestedModelKey,
    modelKey: requestedModelKey,
    modelDisplayName: availableModels.find((model) => model.key === requestedModelKey)?.displayName || requestedModelKey,
  };
  setVolatile(assistantMessage, "detailEvents", []);
  conversation.messages.push(userMessage, assistantMessage);
  conversation.selectedAssistantId = assistantMessage.id;
  activeRun.assistant = assistantMessage;
  conversation.title = conversation.title === "新对话" ? input.slice(0, 36) : conversation.title;
  conversation.updatedAt = Date.now();
  saveSessions();
  $("input").value = "";
  resetComposerInput($("input"));
  try {
    render({ followLatest: true });
    setStatus("正在分配 Runtime…", "running");
    if (attachments.some(attachment => attachment.dataPlane === "local_runtime")) throw new Error("旧本机附件不能上传或派发到云端，请重新选择云端附件");
    const payload = {
      conversationId: conversation.id,
      clientMessageId: userMessage.id,
      input,
      attachmentIds: attachments.map(attachment => attachment.id),
      requestedModelKey,
    };
    activeRun.submitTimeout = setTimeout(() => { activeRun.submitTimedOut = true; activeRun.submitAbortController.abort(); }, 15_000);
    const body = await call("/v3/tasks", {
      schema: "agentloop.task/v3",
      agentId: conversation.agentId || "general-agent",
      executionTarget: { kind: "cloud_pool" },
      dataPolicy: { mode: "cloud" },
      ...payload,
    }, activeRun.submitAbortController.signal);
    clearTimeout(activeRun.submitTimeout);
    activeRun.submitTimeout = null;
    activeRun.assignmentId = body.assignment.id;
    assistantMessage.assignmentId = activeRun.assignmentId;
    assistantMessage.runtimeId = body.assignment.runtimeId;
    const acceptedRemoteRunId = typeof body.assignment.remoteRunId === "string" && body.assignment.remoteRunId.length > 0
      ? body.assignment.remoteRunId
      : undefined;
    if (acceptedRemoteRunId !== undefined) assistantMessage.remoteRunId = acceptedRemoteRunId;
    assistantMessage.runtimeDisplayName = runtimeDisplayNameFor(body.assignment.runtimeId);
    assistantMessage.executionLocation = "cloud";
    if (acceptedRemoteRunId !== undefined) {
      conversation.executionLocation = assistantMessage.executionLocation;
      delete conversation.boundRuntimeId;
      updateComposerControls();
    }
    if (body.assignment.status === "failed") {
      assistantMessage.status = "failed";
      assistantMessage.error = typeof body.assignment.errorMessage === "string" ? body.assignment.errorMessage : "该轮未成功创建 Runtime Run";
      assistantMessage.text = assistantMessage.error;
      completeAssistantMessage(assistantMessage);
      setStatus(assistantMessage.error, "error");
      saveSessions();
      render();
      return;
    }
    setStatus("云端已分配 · SSE 连接中", "running");
    saveSessions();
    render();
    await streamAssignment(activeRun.assignmentId, conversation, assistantMessage, tenantId, ownerUserId, activeRun);
  } catch (error) {
    if (activeRun.assignmentId) {
      if (error?.name !== "AbortError") setStatus("观察连接中断，任务状态以 Runtime 为准；重新打开会话可继续同步", "error");
    } else if (error?.name !== "AbortError" || activeRun.submitTimedOut) { assistantMessage.status = "failed"; assistantMessage.text = activeRun.submitTimedOut ? "发起会话超时，请重试" : submissionFailureMessage(error); completeAssistantMessage(assistantMessage); saveSessions(); render(); setStatus("处理已结束"); }
  } finally {
    if (activeRun.submitTimeout !== null) clearTimeout(activeRun.submitTimeout);
    if (runState.activeByConversation.get(conversation.id) === activeRun) runState.activeByConversation.delete(conversation.id);
    render();
  }
}

let addingSteer = false;
async function runComposerAction() {
  const conversation = activeConversation();
  if (!conversation) return;
  const target = cancellationTarget(runState.activeByConversation.get(conversation.id), conversation.messages);
  if (target.canCancel) {
    const text = $("input").value;
    if (!text.trim() || addingSteer) return;
    addingSteer = true;
    try {
      renderSteerQueue(conversation);
      const queue = steerQueue;
      await queue.add(text);
      if (queue === steerQueue && conversation === activeConversation()) {
        if ($("input").value === text) { $("input").value = ""; resetComposerInput($("input")); }
        setStatus("已加入队列；点击 Steer 后提交给当前任务", "ok");
      }
    }
    catch (error) { setStatus(error.message, "error"); }
    finally { addingSteer = false; }
    return;
  }
  void submit();
}

async function uploadAttachments(fileList) {
  const conversation = activeConversation();
  const tenantId = $("tenant-id").value.trim();
  const ownerUserId = $("user-id").value.trim();
  const selected = [...(fileList || [])].slice(0, Math.max(0, MAX_PENDING_ATTACHMENTS - pendingAttachments(conversation).length));
  $("attachment").value = "";
  if (!conversation || selected.length === 0 || runState.activeByConversation.has(conversation.id)) return;
  if (!sessionState.user || !tenantId || !ownerUserId) { setStatus("请先登录", "error"); return; }
  const rejected = selected.filter((file) => file.size > MAX_ATTACHMENT_BYTES);
  const uploadable = selected.filter((file) => file.size <= MAX_ATTACHMENT_BYTES);
  const failures = rejected.map(attachmentSizeError);
  runState.uploadFailuresByConversation.set(conversation.id, failures);
  if (uploadable.length === 0) {
    render();
    setStatus(uploadFailureStatus(failures), "error");
    return;
  }
  changeUploadCount(conversation.id, uploadable.length);
  render();
  try {
    for (const file of uploadable) {
      try {
        const body = await call("/v1/attachments", {
          conversationId: conversation.id,
          agentId: conversation.agentId || "general-agent",
          originalName: file.name,
          mediaType: file.type || "application/octet-stream",
          contentBase64: await toBase64(file),
        });
        const attachment = body?.attachment;
        if (!attachment || typeof attachment.id !== "string" || typeof attachment.originalName !== "string" || typeof attachment.byteSize !== "number") {
          throw new Error("上传服务返回的附件无效");
        }
        conversation.pendingAttachments = [...pendingAttachments(conversation), attachment].slice(0, MAX_PENDING_ATTACHMENTS);
        saveSessions();
      } catch (error) {
        failures.push(uploadFailureMessage(file, error));
      } finally {
        changeUploadCount(conversation.id, -1);
        render();
      }
    }
  } finally {
    if (uploadCount(conversation.id) === 0 && !runState.activeByConversation.has(conversation.id)) {
      setStatus(failures.length > 0 ? uploadFailureStatus(failures) : "文件已准备好", failures.length > 0 ? "error" : "ok");
    }
  }
}

function attachmentSizeError(file, limit = MAX_ATTACHMENT_BYTES) {
  return `“${file.name}”为 ${formatBytes(file.size)}，超过单个文件 ${formatBytes(limit)} 上限（超出 ${formatBytes(file.size - limit)}），未上传`;
}

function uploadFailureMessage(file, error) {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^attachment exceeds (\d+) bytes$/.exec(message);
  return match === null ? `“${file.name}”上传失败：${message}` : attachmentSizeError(file, Number(match[1]));
}

function uploadFailureStatus(failures) {
  return failures.length === 1 ? failures[0] : `${failures[0]}；另有 ${failures.length - 1} 个文件未上传`;
}

function pendingAttachments(conversation) {
  return Array.isArray(conversation?.pendingAttachments) ? conversation.pendingAttachments : [];
}

function uploadCount(conversationId) {
  return runState.uploadingByConversation.get(conversationId) || 0;
}

function changeUploadCount(conversationId, delta) {
  const next = Math.max(0, uploadCount(conversationId) + delta);
  if (next === 0) runState.uploadingByConversation.delete(conversationId);
  else runState.uploadingByConversation.set(conversationId, next);
}

function removePendingAttachment(conversation, attachmentId) {
  if (!conversation || runState.activeByConversation.has(conversation.id)) return;
  conversation.pendingAttachments = pendingAttachments(conversation).filter((attachment) => attachment.id !== attachmentId);
  saveSessions();
  render();
}

function attachmentSnapshots(attachments) {
  return attachments.map((attachment) => ({
    id: attachment.id,
    originalName: attachment.originalName,
    mediaType: attachment.mediaType || "application/octet-stream",
    byteSize: attachment.byteSize,
  }));
}

async function streamAssignment(assignmentId, conversation, assistant, tenantId, userId, activeRun) {
  activeRun.abortController = new AbortController();
  await observeAssignment({
    baseUrl: `${api}/v1/assignments/${encodeURIComponent(assignmentId)}`,
    headers: { "x-tenant-id": tenantId, "x-user-id": userId },
    signal: activeRun.abortController.signal,
    afterSeq: Math.max(0, ...(assistant.events || []).map((event) => Number.isSafeInteger(event.seq) ? event.seq : 0)),
    onEvent: (event) => onEvent(event, conversation, assistant),
    onStatus: (run) => {
      applyRecoveredRunState(assistant, run);
      requestLiveAssistantUpdate(assistant);
    },
    onRun: (run) => {
      applyRecoveredRunState(assistant, run);
      releaseTerminalComposerLock(conversation, assistant);
      flushTerminalAssistantUpdate(assistant);
      setStatus(run.status === "completed" ? "已完成" : run.status === "cancelled" ? "已停止" : "处理已结束", run.status === "completed" ? "ok" : "");
    },
    onConnection: (state, error) => {
      assistant.connection = state;
      setStatus(state === "connected" ? "已连接 Runtime 事件流" : `连接暂时中断，正在重连；尚未确认任务终态${error ? `：${error}` : ""}`, state === "connected" ? "running" : "error");
    },
  });
  if (["completed", "failed", "cancelled"].includes(assistant.status)) {
    await Promise.all([refreshArtifacts(assignmentId, assistant, tenantId, userId), hydrateCommandEvidence(assistant, tenantId, userId),
      refreshRunUsage(assignmentId, assistant, tenantId, userId)]);
  }
}

async function refreshRunUsage(assignmentId, assistant, tenantId, userId) {
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assignmentId)}`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
    if (!response.ok) return;
    const body = await response.json();
    if (body?.run?.status !== assistant.status || !body.run.usage || typeof body.run.usage !== "object") return;
    assistant.usage = body.run.usage;
    saveSessions(); render();
  } catch { /* Usage is optional; preserve the confirmed Run result. */ }
}

function resumeAssignmentObservation(conversation, assistant, tenantId, userId) {
  if (runState.activeByConversation.has(conversation.id)) return;
  const activeRun = { assignmentId: assistant.assignmentId, abortController: null, assistant };
  runState.activeByConversation.set(conversation.id, activeRun);
  void streamAssignment(assistant.assignmentId, conversation, assistant, tenantId, userId, activeRun)
    .catch(() => { setStatus("观察连接中断，任务状态以 Runtime 为准", "error"); })
    .finally(() => {
      if (runState.activeByConversation.get(conversation.id) === activeRun) runState.activeByConversation.delete(conversation.id);
      saveSessions(); render();
    });
}

function onEvent(event, conversation, assistant) {
  if (!event || typeof event.type !== "string") return false;
  if (event.type === "error" || event.type === "stream.error") { setStatus("事件流暂时不可用，任务状态以 Runtime 为准", "error"); return false; }
  const terminal = projectAssistantEvent(assistant, event);
  assistant.events = mergeRuntimeEvents(assistant.events, [event]);
  if (conversation.id === activeConversation()?.id) steerQueue?.reconcile(assistant.inputMessages || []);
  setVolatile(assistant, "detailEvents", mergeDetailEvents(assistant.detailEvents, [event]));
  if (assistant.assignmentId && isArtifactProjectionEvent(event)) {
    void refreshArtifacts(assistant.assignmentId, assistant, $("tenant-id").value.trim(), $("user-id").value.trim());
  }
  if (terminal) { assistant.processOpen = false; assistant.connection = undefined; completeAssistantMessage(assistant, event); }
  conversation.updatedAt = Math.max(finiteNumber(conversation.updatedAt, 0), finiteNumber(event.createdAt, 0));
  if (event.type === "run.waiting_user" && assistant.assignmentId) {
    void refreshHumanLoop(assistant.assignmentId, assistant, $("tenant-id").value.trim(), $("user-id").value.trim()).then((changed) => { if (changed) { saveSessions(); render(); } });
    setStatus("等待你的确认或补充信息", "running");
  }
  if (assistant.assignmentId && ["round.completed", "round.next.started", "round.next.failed"].includes(event.type)) {
    void refreshRounds(assistant.assignmentId, assistant, $("tenant-id").value.trim(), $("user-id").value.trim()).then((changed) => {
      if (changed) { saveSessions(); render(); }
    });
  }
  if (terminal) {
    releaseTerminalComposerLock(conversation, assistant);
    flushTerminalAssistantUpdate(assistant);
    setStatus(event.type === "run.completed" ? "已完成" : event.type === "run.cancelled" ? "已停止" : "处理已结束", assistant.status === "completed" ? "ok" : "");
    return true;
  }
  requestLiveAssistantUpdate(assistant);
  return false;
}

function isArtifactProjectionEvent(event) {
  if (event?.type === "candidate.approved" || event?.type === "plan.step.completed" || event?.type === "terminal.delivery_committed" || event?.type === "run.completed") return true;
  if (event?.type !== "tool.completed") return false;
  const toolName = String(event.data?.toolName || "");
  if (!ARTIFACT_PRODUCING_TOOLS.has(toolName)) return false;
  if (toolName !== "computer_run_command") return true;
  try {
    const result = JSON.parse(typeof event.data?.result === "string" ? event.data.result : "{}");
    return (Array.isArray(result?.fileChanges) && result.fileChanges.some((change) => change?.changeType !== "deleted"))
      || (typeof result?.stdout === "string" && /\.(?:pdf|png|jpe?g|webp|gif|svg|html?|md|txt|csv|json|docx?|pptx|xlsx)\b/iu.test(result.stdout));
  } catch {
    return false;
  }
}

async function refreshRounds(assignmentId, assistant, tenantId, userId) {
  if (!assignmentId || !assistant) return false;
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assignmentId)}/rounds`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
    if (!response.ok) return false;
    const body = await response.json();
    const next = Array.isArray(body.rounds) ? body.rounds : [];
    const changed = JSON.stringify(assistant.rounds || []) !== JSON.stringify(next);
    assistant.rounds = next;
    return changed;
  } catch {
    return false;
  }
}

async function refreshArtifacts(assignmentId, assistant, tenantId, userId) {
  let routerArtifactsLoaded = false;
  let artifactFailure;
  const currentArtifacts = () => Array.isArray(assistant.artifacts) ? assistant.artifacts : [];
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assignmentId)}/artifacts`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
    if (response.ok) {
      const body = await response.json();
      assistant.artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];
      routerArtifactsLoaded = true;
    } else {
      artifactFailure = `Router 产物查询失败（HTTP ${response.status}）`;
    }
  } catch (error) {
    artifactFailure = error instanceof Error ? error.message : "Router 产物查询失败";
  }

  if (currentArtifacts().length > 0) {
    assistant.artifactState = "available";
    delete assistant.artifactError;
  } else if (artifactFailure) {
    assistant.artifactState = "unavailable";
    assistant.artifactError = artifactFailure;
  } else if (routerArtifactsLoaded) {
    assistant.artifactState = "empty";
    delete assistant.artifactError;
  }
  if (routerArtifactsLoaded || currentArtifacts().length > 0 || artifactFailure) {
    saveSessions();
    render();
  }
}

async function cancelActive() {
  const conversation = activeConversation();
  if (!conversation) return;
  const target = cancellationTarget(runState.activeByConversation.get(conversation.id), conversation.messages);
  if (!target.canCancel || !target.assistant) return;
  if (!target.assignmentId) {
    if (target.activeRun?.assistant) {
      target.activeRun.assistant.status = "cancelled";
      target.activeRun.assistant.text = "已停止发起会话";
      target.activeRun.assistant.reasoning = "";
      completeAssistantMessage(target.activeRun.assistant);
      saveSessions();
      render();
    }
    target.activeRun?.submitAbortController?.abort();
    setStatus("已停止发起会话", "error");
    return;
  }
  if (runState.cancellingAssignmentIds.has(target.assignmentId)) return;
  runState.cancellingAssignmentIds.add(target.assignmentId);
  render();
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(target.assignmentId)}/cancel`, { method: "POST", headers: { "x-tenant-id": $("tenant-id").value.trim(), "x-user-id": $("user-id").value.trim() } });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
    if (!applyRecoveredRunState(target.assistant, body?.run)) throw new Error("停止请求未返回可确认的终态");
    target.activeRun?.abortController?.abort();
    saveSessions();
    setStatus(body.run.status === "cancelled" ? "已停止" : body.run.status === "completed" ? "已完成" : "处理已结束", body.run.status === "completed" ? "ok" : "");
  } catch (error) {
    setStatus(`停止失败：${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    runState.cancellingAssignmentIds.delete(target.assignmentId);
    render();
  }
}

/**
 * A streaming event belongs to one assistant turn. Keep its repaint scoped
 * to that card so an active later turn does not replace completed history.
 */
function requestLiveAssistantUpdate(assistant) {
  if (typeof assistant?.id === "string") runState.pendingLiveAssistantIds.add(assistant.id);
  liveUpdates.request();
}

function flushTerminalAssistantUpdate(assistant) {
  if (typeof assistant?.id === "string") runState.pendingLiveAssistantIds.delete(assistant.id);
  // Terminal state also changes the composer/action controls, so it is one of
  // the deliberately full renders rather than a card-only streaming update.
  liveUpdates.flush();
}

function releaseTerminalComposerLock(conversation, assistant) {
  return releaseTerminalRun(runState, conversation?.id, assistant);
}

function renderPendingLiveAssistantMessages() {
  const coordination = typeof runState !== "undefined"
    ? runState
    : { pendingLiveAssistantIds: typeof pendingLiveAssistantIds !== "undefined" ? pendingLiveAssistantIds : new Set() };
  const messageIds = [...coordination.pendingLiveAssistantIds];
  coordination.pendingLiveAssistantIds.clear();
  const conversation = activeConversation();
  if (!conversation || renderedConversationId !== conversation.id) { render(); return; }
  const messages = (conversation.messages || []).filter((message) => message?.role === "assistant" && messageIds.includes(message.id));
  // Events for a background conversation have no visible surface to update.
  if (messages.length === 0) return;
  const cards = messages.map((message) => ({
    message,
    card: document.querySelector(`[data-assistant-message="${CSS.escape(message.id)}"]`),
  }));
  // A new conversation/card or an intervening structural render needs the
  // normal path once; afterwards each event replaces only its own live card.
  if (cards.some(({ card }) => card === null)) { render(); return; }
  const conversationScroll = $("conversation-scroll");
  const followConversation = isNearBottom(conversationScroll);
  const previousConversationTop = conversationScroll.scrollTop;
  for (const { message, card } of cards) {
    const previousOutput = card.querySelector(".live-output-text");
    const followOutput = previousOutput === null || isNearBottom(previousOutput);
    const previousOutputTop = previousOutput?.scrollTop ?? 0;
    const replacement = updateMessageNode(message, card);
    if (replacement === null) { render(); return; }
    bindAssistantCard(replacement, conversation, conversation.messages || []);
    const output = replacement.querySelector(".live-output-text");
    if (output) output.scrollTop = nextScrollTop(output, followOutput, previousOutputTop);
  }
  conversationScroll.scrollTop = nextScrollTop(conversationScroll, followConversation, previousConversationTop);
}

function render({ followLatest = false } = {}) {
  runState.pendingLiveAssistantIds.clear();
  const conversation = activeConversation(); if (!conversation) return;
  applyArtifactPanelWidth();
  $("workspace")?.classList.toggle("artifact-open", artifactPanelOpen && inlineArtifactPreview !== undefined);
  const conversationScroll = $("conversation-scroll");
  const followConversation = renderedConversationId !== conversation.id || isNearBottom(conversationScroll) || followLatest;
  const previousReasoning = document.querySelector(".reasoning-body");
  const followReasoning = previousReasoning === null || isNearBottom(previousReasoning);
  const previousReasoningTop = previousReasoning?.scrollTop ?? 0;
  // Live output is deliberately capped inside its reply card. Snapshot each
  // card separately before replacing the DOM so a running answer follows new
  // output, while a reader who scrolled up to inspect earlier text stays put.
  const previousLiveOutputs = new Map([...document.querySelectorAll(".msg.assistant.live .live-output-text")]
    .flatMap((output) => {
      const messageId = output.closest("[data-assistant-message]")?.dataset.assistantMessage;
      return messageId === undefined ? [] : [[messageId, {
        follow: isNearBottom(output),
        scrollTop: output.scrollTop,
      }]];
    }));
  conversationState.activeId = conversation.id; $("conversation-title").textContent = conversation.title; $("conversation-id").textContent = `conversation: ${conversation.id}`;
  const orderedSessions = sortSessions(conversationState.sessions.filter(item => (item.agentId || "general-agent") === selectedAgentId));
  const visibleSessions = orderedSessions.slice(0, conversationState.visibleLimit);
  const canLoadMoreConversations = conversationState.hasMore || orderedSessions.length > visibleSessions.length;
  $("sessions").innerHTML = visibleSessions.map(item => {
    const active = item.id === conversationState.activeId, latestUser = (item.messages || []).findLast(message => message.role === "user");
    const preview = latestUser?.text?.trim().replace(/\s+/g, " ").slice(0, 100) || conversationTurnLabel(item);
    const updatedAt = finiteNumber(item.updatedAt, 0) || finiteNumber(item.createdAt, 0);
    const date = updatedAt ? new Date(updatedAt) : undefined, today = new Date();
    const time = date ? date.toDateString() === today.toDateString() ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" }) : "";
    const tooltip = [item.title, preview, time].filter(Boolean).join("\n");
    return `<div class="session-wrap${active ? " is-active" : ""}"><button type="button" class="session${active ? " active" : ""}" data-session="${escapeHtml(item.id)}" ${active ? 'aria-current="true"' : ""} title="${escapeHtml(tooltip)}"><span class="session-title">${escapeHtml(item.title)}</span><span class="session-date">${escapeHtml(time)}</span></button><button type="button" class="session-delete" data-delete-session="${escapeHtml(item.id)}" aria-label="删除会话：${escapeHtml(item.title)}" title="删除会话"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 5.5h12M8 3.5h4M6 5.5l.6 11h6.8l.6-11M8.5 8.5v5M11.5 8.5v5" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div>`;
  }).join("") + (canLoadMoreConversations ? `<button id="load-more-conversations" class="sessions-more" type="button" ${conversationState.loadingMore ? "disabled" : ""}>${conversationState.loadingMore ? "加载中…" : "加载更多对话"}</button>` : "");
  document.querySelectorAll("[data-session]").forEach((button) => button.addEventListener("click", () => void selectConversation(button.dataset.session)));
  $("load-more-conversations")?.addEventListener("click", () => {
    if (conversationState.hasMore) void loadConversationPage(false);
    else { conversationState.visibleLimit += CONVERSATION_PAGE_SIZE; render(); }
  });
  document.querySelectorAll("[data-delete-session]").forEach((button) => {
    button.disabled = runState.deletingConversationIds.has(button.dataset.deleteSession);
    button.addEventListener("click", () => void deleteConversation(button.dataset.deleteSession));
  });
  const messages = conversation.messages || []; $("empty-state").hidden = messages.length > 0; syncConversationMessages(conversation, messages);
  const selectedAssistant = selectedAssistantMessage(conversation, messages);
  const activeRun = runState.activeByConversation.get(conversation.id);
  const cancelTarget = cancellationTarget(activeRun, messages);
  const deviceConversationRetired = retiredDeviceConversation(conversation);
  const agentUnavailable = agentCatalogLoaded && !availableAgents.some(agent => agent.agentId === (conversation.agentId || "general-agent"));
  const cancellingKey = cancelTarget.assignmentId;
  const primaryAction = $("submit");
  const stopping = cancelTarget.canCancel;
  primaryAction.disabled = uploadCount(conversation.id) > 0 || agentUnavailable || (!stopping && (activeRun !== undefined || deviceConversationRetired));
  primaryAction.classList.remove("is-stop"); primaryAction.textContent = "↑";
  primaryAction.setAttribute("aria-label", stopping ? "加入待处理队列" : "发送任务"); primaryAction.title = stopping ? "加入待处理队列" : "发送任务";
  let stop = $("steer-stop");
  if (!stop) { stop = document.createElement("button"); stop.id = "steer-stop"; stop.type = "button"; stop.textContent = "■"; stop.title = "停止当前任务"; stop.setAttribute("aria-label", "停止当前任务"); stop.onclick = () => void cancelActive(); primaryAction.before(stop); }
  stop.hidden = !stopping; stop.disabled = cancellingKey !== undefined && runState.cancellingAssignmentIds.has(cancellingKey);
  renderSteerQueue(conversation);
  $("upload-file").disabled = agentUnavailable || deviceConversationRetired || activeRun !== undefined || uploadCount(conversation.id) > 0 || pendingAttachments(conversation).length >= MAX_PENDING_ATTACHMENTS;
  renderPendingAttachments(conversation);
  // The artifact pane has its own selection: while a new turn is running the
  // user can still preview a product from any earlier assistant reply. Do not
  // let the conversation's current (usually latest) selection hide that pane.
  renderArtifacts();
  bindArtifactActions($("artifacts-section"));
  conversationScroll.scrollTop = nextScrollTop(conversationScroll, followConversation, conversationScroll.scrollTop);
  const reasoningBody = document.querySelector(".reasoning-body");
  if (reasoningBody) reasoningBody.scrollTop = nextScrollTop(reasoningBody, followReasoning, previousReasoningTop);
  document.querySelectorAll(".msg.assistant.live .live-output-text").forEach((output) => {
    const messageId = output.closest("[data-assistant-message]")?.dataset.assistantMessage;
    const previous = messageId === undefined ? undefined : previousLiveOutputs.get(messageId);
    output.scrollTop = nextScrollTop(output, previous?.follow ?? true, previous?.scrollTop ?? 0);
  });
  renderedConversationId = conversation.id;
}

function captureAssistantUi(card, message) {
  for (const [attribute, key] of [["data-tool-group", "processTools"], ["data-tool-call", "processToolDetails"], ["data-protocol-seq", "processProtocol"]]) {
    for (const details of card.querySelectorAll(`[${attribute}]`)) {
      message[key] ||= {}; message[key][details.getAttribute(attribute)] = details.open;
    }
  }
  const reasoning = card.querySelector(".live-reasoning");
  if (reasoning) message.reasoningOpen = reasoning.open;
}

function updateMessageNode(message, previous) {
  if (previous && hasSelectedTextWithin(window.getSelection(), previous)) return previous;
  if (previous && message.role === "assistant") captureAssistantUi(previous, message);
  const markup = renderMessage(message);
  if (previous?.messageMarkup === markup && previous.messageArtifacts === message.artifacts) return previous;
  const template = document.createElement("template"); template.innerHTML = markup;
  const next = template.content.firstElementChild;
  next.dataset.messageId = message.id; next.messageMarkup = markup;
  next.messageArtifacts = message.artifacts;
  const output = next.querySelector(".live-output-text");
  if (output && message.assignmentId) {
    next.releaseReplyImages = prepareReplyArtifacts(output, message, async (artifact, signal) => {
      const { endpoint, headers } = artifactTransport(message, artifact);
      return (await fetchBytes(endpoint, headers, signal)).blob();
    });
  }
  const oldForm = previous?.querySelector("form[data-human-loop]"), nextForm = next.querySelector("form[data-human-loop]");
  const sameRequest = oldForm && nextForm && oldForm.dataset.humanLoop === nextForm.dataset.humanLoop && oldForm.dataset.requestRevision === nextForm.dataset.requestRevision;
  const focused = previous?.contains(document.activeElement) ? document.activeElement : undefined;
  if (sameRequest) nextForm.replaceWith(oldForm);
  previous?.releaseReplyImages?.();
  if (previous) previous.replaceWith(next);
  revealPlan(next, previous, message.status === "running", $("conversation-scroll"));
  if (sameRequest && oldForm.contains(focused)) focused.focus({ preventScroll: true });
  return next;
}

function syncConversationMessages(conversation, messages) {
  const container = $("messages");
  if (renderedConversationId !== conversation.id) {
    for (const node of container.children) node.releaseReplyImages?.();
    container.replaceChildren();
  }
  const previous = new Map([...container.children].map(node => [node.dataset.messageId, node]));
  const ids = new Set(messages.map(message => message.id));
  for (const [id, node] of previous) if (!ids.has(id)) {
    node.releaseReplyImages?.();
    node.remove();
  }
  let cursor = container.firstElementChild;
  for (const message of messages) {
    const old = previous.get(message.id);
    const node = updateMessageNode(message, old);
    if (cursor === old) cursor = node;
    if (!node.parentNode) container.insertBefore(node, cursor);
    else if (node !== cursor) container.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
    if (message.role === "assistant") bindAssistantCard(node, conversation, messages);
  }
}

function bindAssistantCard(card, conversation, messages) {
  const message = messages.find(message => message.id === card.dataset.assistantMessage);
  if (!message || card.controlsBound) return;
  card.controlsBound = true;
  for (const [selector, key] of [["data-process-toggle", "processOpen"], ["data-artifacts-toggle", "artifactsExpanded"]]) {
    card.querySelectorAll(`[${selector}]`).forEach(button => { button.onclick = () => {
      message[key] = button.getAttribute("aria-expanded") !== "true";
      render();
    }; });
  }
  const form = card.querySelector("form[data-human-loop]");
  if (form && !form.responseBound) {
    form.responseBound = true;
    bindHumanLoop(form, message.humanLoop, (request, value) => submitHumanLoop(message.id, request, value), {
      uploadFiles: async files => {
        const refs = [];
        for (const file of files) {
          if (!file.size || file.size > MAX_ATTACHMENT_BYTES) throw new Error('附件为空或超过大小限制。');
          const { attachment } = await call('/v1/attachments', { conversationId: conversation.id,
            agentId: conversation.agentId || 'general-agent', originalName: file.name,
            mediaType: file.type || 'application/octet-stream', contentBase64: await toBase64(file) });
          refs.push(attachment.id);
        }
        return refs;
      },
    });
  }
  card.querySelectorAll('[data-tool-call]').forEach(details => { details.ontoggle = () => {
    if (!details.open || !message.assignmentId || message.commandEvidence?.[details.dataset.toolCall]) return;
    void hydrateCommandEvidence(message, $("tenant-id").value.trim(), $("user-id").value.trim()).then(() => requestLiveAssistantUpdate(message));
  }; });
  bindArtifactActions(card);
  card.querySelectorAll("[data-checkpoint-start]").forEach(button => { button.onclick = () => void startFromCheckpoint(button.dataset.checkpointStart); });
}

function bindArtifactActions(container) {
  container?.querySelectorAll("[data-artifact-card]").forEach(card => { card.onclick = event => {
    if (event.target.closest("button, a, input, select, textarea") || card.dataset.artifactPreviewable === "false") return;
    void previewArtifact(card.dataset.artifactCard, card.dataset.artifactAssistant);
  }; });
  container?.querySelectorAll("[data-artifact-download]").forEach(button => { button.onclick = () => void downloadArtifact(button.dataset.artifactDownload, button.dataset.artifactAssistant); });
  container?.querySelectorAll("[data-artifact-preview]").forEach(button => { button.onclick = () => void previewArtifact(button.dataset.artifactPreview, button.dataset.artifactAssistant); });
}

async function deleteConversation(conversationId) {
  const conversation = conversationState.sessions.find((item) => item.id === conversationId);
  if (!conversation || runState.deletingConversationIds.has(conversationId)) return;
  const recoveryOnly = conversation.historySource === "browser_recovery";
  if (runState.activeByConversation.has(conversationId) || (!recoveryOnly && (conversation.messages || []).some((message) => message.role === "assistant" && message.status === "running"))) {
    setStatus("会话仍有运行中的任务，请先停止后再删除", "error");
    showToast("会话仍在执行，请先停止任务后再删除。", "error");
    return;
  }
  const hasRouterConversation = !recoveryOnly && (Number(conversation.runCount || 0) > 0 || (conversation.messages || []).some((message) => typeof message.assignmentId === "string"));
  runState.deletingConversationIds.add(conversationId);
  render();
  try {
    const deletions = [];
    if (hasRouterConversation) {
      // A Router/database switch must never leave the only delete affordance
      // disabled indefinitely behind a stalled proxy or locked legacy store.
      deletions.push(routerClient.request(`/v1/conversations/${encodeURIComponent(conversationId)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000), headers: { "x-tenant-id": $("tenant-id").value.trim(), "x-user-id": $("user-id").value.trim() } })
        .then(async (response) => { if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error || `HTTP ${response.status}`); } }));
    }
    await Promise.all(deletions);
    conversationState.sessions = conversationState.sessions.filter((item) => item.id !== conversationId);
    if (conversationState.activeId === conversationId) conversationState.activeId = conversationState.sessions[0]?.id ?? newConversation().id;
    saveSessions();
    setStatus(recoveryOnly ? "已从本机恢复缓存移除；原 Router 数据库中的历史未被删除" : "会话已删除", "ok");
    showToast(recoveryOnly ? "已移除本机恢复缓存，原历史仍保留。" : "会话已删除");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = reason === "conversation_active_runs_prevent_delete" ? "会话仍在执行或等待状态确认，请稍后再试。" : `删除会话失败：${reason}`;
    setStatus(message, "error"); showToast(message, "error");
  } finally {
    runState.deletingConversationIds.delete(conversationId);
    render();
  }
}

function selectedAssistantMessage(conversation, messages = conversation?.messages || []) {
  const selected = messages.find((message) => message.role === "assistant" && message.id === conversation?.selectedAssistantId);
  return selected || [...messages].reverse().find((message) => message.role === "assistant");
}


function conversationTurnLabel(conversation) {
  if (conversation.messages?.length) return `${Math.ceil(conversation.messages.length / 2)} 轮`;
  if (finiteNumber(conversation.runCount, 0) > 0) return `${conversation.runCount} 轮`;
  return "开始一个新话题";
}

function renderMessage(message) {
  if (message.role === "user") {
    const attachments = Array.isArray(message.attachments) ? message.attachments : (message.files || []).map((name) => ({ originalName: name }));
    const askedAt = formatMessageTime(message.createdAt);
    return `<article class="msg user" data-message-id="${escapeHtml(message.id)}"><div class="msg-body"><div class="msg-bubble"><div class="msg-role">你</div>${attachments.length ? `<div class="msg-source-row" aria-label="本轮上传文件">${attachments.map(renderAttachmentChip).join("")}</div>` : ""}<div class="msg-text">${escapeHtml(message.text)}</div>${renderMessageFooter(message, askedAt ? `提问于 ${askedAt}` : "", "提问")}</div></div></article>`;
  }
  const presentation = assistantMessagePresentation(message.status);
  const isSelected = selectedAssistantMessage(activeConversation())?.id === message.id;
  const isLive = presentation.isLive;
  const plan = message.plan || [];
  const provenance = renderExecutionProvenance(message);
  const reasoning = isLive && message.reasoning ? `<details class="live-reasoning"${message.reasoningOpen !== false ? " open" : ""}><summary>模型思考</summary><div class="reasoning-body">${formatText(message.reasoning)}</div></details>` : "";
  const humanLoop = renderHumanLoop(message);
  const recovery = renderRecovery(message);
  const interimOutput = !isLive && message.text && message.status !== "failed" ? renderMarkdown(message.text) : "";
  // A pending Human-in-the-Loop request is the current actionable state. Keep
  // any useful interim model text, but never let it displace the response
  // controls the user needs in order to continue the Run.
  const projectedOutput = `${interimOutput}${recovery}`;
  const artifacts = (message.artifacts || []).filter(artifact =>
    artifact && typeof artifact.id === "string" && !isExecutionLogArtifact(artifact) && isFinalDeliveryArtifact(artifact));
  const artifactSummary = message.status === "completed" ? completedArtifactSummary(artifacts) : "";
  const emptyOutput = isLive
    ? (typeof message.progress === "string" && message.progress.trim()
      ? `<div class="live-progress" role="status">${escapeHtml(message.progress)}</div>`
      : `<span class="thinking"><i></i><i></i><i></i></span>`)
    : `<span class="terminal-empty">${escapeHtml(artifactSummary || presentation.emptyText)}</span>`;
  const output = message.status === "failed"
    ? `${message.partialText?.trim() ? `<div class="partial-result">${renderMarkdown(message.partialText)}</div>` : `<div class="failure-title">${formatText(message.error || presentation.emptyText)}</div>`}${recovery}`
    : projectedOutput || emptyOutput;
  const stateLabel = message.humanLoop?.status === "open" ? "等待你的输入" : message.recovery?.status === "required" || message.recovery?.status === "advancing" ? "正在恢复" : presentation.label;
  const stateIcon = presentation.icon;
  const completedAt = formatMessageTime(message.completedAt);
  const duration = formatConversationDuration(message.createdAt, message.completedAt);
  const liveEventIndicator = renderLiveEventIndicator(message);
  const timingParts = [completedAt ? `回答结束于 ${completedAt}${duration ? ` · 耗时 ${duration}` : ""}` : "",
    !isLive && message.usage ? runCacheUsageLabel(message.usage) : ""].filter(Boolean);
  const responseTiming = renderMessageFooter(message, escapeHtml(timingParts.join(" · ")), "回答", liveEventIndicator);
  const processOpen = message.processOpen === undefined ? isLive : message.processOpen === true;
  const planContent = plan.map(step => `<p>${formatText(step.objective || step.id || "未命名步骤")}</p>`).join("");
  const process = renderProcess({ ...message, events: message.detailEvents || message.events || [], toolEvidence: message.commandEvidence }, message.processTools, message.processProtocol, processOpen, message.processToolDetails, liveProgressForEvent, { renderMarkdown, cacheOwner: message, planContent, fallbackToolLabel });
  const processHeading = `${stateLabel}${!isLive && duration ? ` · 耗时 ${duration}` : ""}`;
  const inlineArtifacts = renderInlineArtifacts(message, artifacts);
  return `<article class="msg assistant ${isLive ? "live" : "final"} ${isSelected ? "selected" : ""}" data-assistant-message="${escapeHtml(message.id)}"><img class="msg-avatar logo-image" src="/shared/assets/xuanwu-mascot-icon.png" alt="Runtime" /><div class="msg-body"><div class="live-card ${presentation.cardClass}"><div class="live-head"><span class="assistant-state ${message.status}">${stateIcon || (isLive ? `<span class="thinking"><i></i><i></i><i></i></span>` : "")}</span><button type="button" class="process-toggle" data-process-toggle="${escapeHtml(message.id)}" aria-expanded="${processOpen}" aria-controls="process-${escapeHtml(message.id)}">${escapeHtml(processHeading)}<span aria-hidden="true">${processOpen ? "⌄" : "›"}</span></button>${provenance}</div><div class="execution-process" id="process-${escapeHtml(message.id)}"${!processOpen && !(message.inputMessages || []).length ? " hidden" : ""}>${reasoning ? `<div${processOpen ? "" : " hidden"}>${reasoning}</div>` : ""}${process || (isLive ? emptyOutput : "")}</div>${isLive ? "" : `<div class="live-output-text md">${output}</div>`}${isLive ? humanLoop + recovery : ""}${inlineArtifacts}${responseTiming}</div></div></article>`;
}

function renderExecutionProvenance(message) {
  return `<span class="execution-provenance" aria-label="本轮执行来源">${executionProvenanceParts(message, availableModels).map((part) => `<span class="execution-provenance-chip ${escapeHtml(part.kind)}">${escapeHtml(part.label)}</span>`).join("")}</span>`;
}

function renderInlineArtifacts(assistant, artifacts) {
  if (!assistant || !["completed", "failed", "cancelled"].includes(assistant.status)) return "";
  if (!artifacts.length) return assistant.artifactState === "unavailable" ? `<section class="inline-artifacts"><div class="artifact-inline-error">产物暂不可用：${escapeHtml(assistant.artifactError || "Runtime 当前不可用")}</div></section>` : "";
  const expanded = assistant.artifactsExpanded === true;
  const visible = expanded ? artifacts : artifacts.slice(0, 3);
  const cards = `<div class="desktop-artifact-list">${visible.map(item => renderArtifactCard(item, assistant.id, assistant.status)).join("")}</div>`;
  return `<section class="inline-artifacts" aria-label="本轮产物"><div class="artifact-summary"><span class="artifact-summary-icon" aria-hidden="true">▤</span><span><strong>本轮产物</strong><small>${artifacts.length} 个文件</small></span></div>${cards}${artifacts.length > 3 ? `<button type="button" class="artifact-list-toggle" data-artifacts-toggle="${escapeHtml(assistant.id)}" aria-expanded="${expanded}">${expanded ? "收起" : `展开其余 ${artifacts.length - 3} 个文件`}</button>` : ""}</section>`;
}

function renderArtifactCard(artifact, assistantId, assistantStatus = "completed") {
  const previewLabel = artifact.previewable === false ? "预览不可用" : "预览";
  const label = assistantStatus === "completed" && isFinalDeliveryArtifact(artifact) ? "已交付" : "阶段产物";
  const verification = artifactVerificationLabel(artifact);
  const limitations = Array.isArray(artifact.verification?.limitations) ? artifact.verification.limitations : [];
  return `<div class="desktop-artifact-row" data-artifact-card="${escapeHtml(artifact.id)}" data-artifact-assistant="${escapeHtml(assistantId)}" data-artifact-previewable="${artifact.previewable === false ? "false" : "true"}"><button type="button" class="desktop-artifact" data-artifact-preview="${escapeHtml(artifact.id)}" data-artifact-assistant="${escapeHtml(assistantId)}"${artifact.previewable === false ? " disabled" : ""}><span class="desktop-artifact-icon" aria-hidden="true">▤</span><span class="desktop-artifact-name" title="${escapeHtml(artifact.name || artifact.path)}">${escapeHtml(artifact.title || artifact.name || artifact.path)}</span><small title="${escapeHtml([label, verification, ...limitations].join(" · "))}">${formatBytes(artifact.bytes)} · ${previewLabel}</small></button><button type="button" class="desktop-artifact-download" data-artifact-download="${escapeHtml(artifact.id)}" data-artifact-assistant="${escapeHtml(assistantId)}" aria-label="下载 ${escapeHtml(artifact.name || artifact.path)}">下载</button></div>`;
}


function renderLiveEventIndicator(message) {
  const events = Array.isArray(message?.detailEvents) && message.detailEvents.length ? message.detailEvents : (message?.events || []);
  const latest = events.at(-1);
  const seq = numberValue(latest?.seq);
  const type = stringValue(latest?.type);
  const running = ["running", "waiting"].includes(message?.status);
  if (seq === undefined && !type && !running) return "";
  // Live telemetry belongs to active work; the terminal report already explains the outcome.
  if (!running) return "";
  const terminal = !running;
  const eventNumber = seq === undefined ? "进行中" : `#${seq}`;
  const eventLabel = type ? eventTypeLabel(latest) : "正在连接 Runtime";
  return `<span class="live-event-indicator ${running ? "active" : ""} ${terminal ? "terminal" : ""} ${escapeHtml(message?.status || "")}" data-event-seq="${escapeHtml(seq ?? "pending")}" title="${escapeHtml(type || eventLabel)}" ${running ? 'role="status" aria-live="polite"' : ""}><i class="live-event-pulse" aria-hidden="true"></i><span class="live-event-number">${escapeHtml(eventNumber)}</span><small>${escapeHtml(eventLabel)}</small></span>`;
}


function eventTypeLabel(event) {
  switch (event.type) {
    case "run.started": return "任务已开始";
    case "run.completed": return "任务已完成";
    case "run.failed": return "处理已结束";
    case "run.cancelled": return "任务已取消";
    case "assistant.streaming": return "正在生成回复";
    case "assistant.committed": return event.data?.toolCalls?.length ? "准备调用工具" : "正在整理结果";
    case "assistant.tool_call.committed":
    case "tool.planned": return "准备调用工具";
    case "tool.dispatched": return "正在使用工具";
    case "tool.completed": return event.data?.isError === true ? "工具返回错误" : "工具已返回结果";
    case "tool.failed": return "工具调用失败";
    case "tool.rejected": return "工具调用被拒绝";
    case "plan.step.started": return "步骤已开始";
    case "plan.step.completed": return "当前步骤已完成";
    default: return liveProgressForEvent(event) || "进度已更新";
  }
}


function renderMessageFooter(message, timing, kind, eventFeedback = "") {
  const label = `复制${kind}`;
  return `<div class="message-footer${eventFeedback ? " event-feedback" : ""}">${eventFeedback}${timing ? `<div class="message-timing">${timing}</div>` : ""}<button type="button" class="message-copy" data-copy-message="${escapeHtml(message.id)}" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="2"></rect><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path></svg></button></div>`;
}

async function copyConversationMessage(message, button) {
  const text = message?.status === "failed" ? (message.partialText || "") : (typeof message?.text === "string" ? message.text : "");
  const kind = message?.role === "user" ? "提问" : "回答";
  if (!text) { setStatus(`暂无可复制的${kind}内容`, "error"); return; }
  try {
    await copyText(text);
    showCopyFeedback(button, kind);
    setStatus(`已复制${kind}`, "ok");
  } catch {
    setStatus(`复制${kind}失败，请检查浏览器权限`, "error");
  }
}

function showCopyFeedback(button, kind) {
  if (!(button instanceof HTMLButtonElement)) return;
  if (button.copyFeedbackTimer) window.clearTimeout(button.copyFeedbackTimer);
  button.classList.add("copied");
  button.setAttribute("aria-label", `已复制${kind}`);
  button.title = `已复制${kind}`;
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"></path></svg>';
  button.copyFeedbackTimer = window.setTimeout(() => {
    button.classList.remove("copied");
    button.setAttribute("aria-label", `复制${kind}`);
    button.title = `复制${kind}`;
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="2"></rect><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path></svg>';
  }, 1600);
}

async function copyText(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("Clipboard copy was rejected");
}

async function refreshHumanLoop(assignmentId, assistant, tenantId, userId) {
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assignmentId)}/human-loop/current`, { headers: { "x-tenant-id": tenantId, "x-user-id": userId } });
    if (!response.ok) return false;
    const request = (await response.json())?.request;
    const next = request && request.status === "open" ? request : undefined;
    if (JSON.stringify(assistant.humanLoop) === JSON.stringify(next)) return false;
    assistant.humanLoop = next;
    return true;
  } catch { return false; }
}

function renderHumanLoop(message) {
  return message.status === "running" && message.humanLoop?.status === "open" ? renderInlineHumanLoop(message.humanLoop) : renderResolvedHumanLoops(message);
}

function renderResolvedHumanLoops(message) {
  const history = Array.isArray(message.humanLoopHistory) ? message.humanLoopHistory : [];
  if (!history.length) return "";
  return `<section class="human-loop-history" aria-label="已回答的人工决策">${history.map((entry) => {
    const responseText = humanLoopResponseText(entry.request, entry.value);
    const responseLabel = entry.request?.responseSchema?.type === "form" ? "已填写" : "已选择";
    return `<details><summary><span>${responseLabel}</span><strong>${escapeHtml(responseText)}</strong></summary><p>${escapeHtml(entry.request?.title || "人工决策")}</p><div><b>决策问题</b><span>${escapeHtml(entry.request?.prompt || "")}</span></div></details>`;
  }).join("")}</section>`;
}


function renderRecovery(message) {
  const checkpoint = message.checkpoint;
  if (checkpoint?.id) {
    const starting = checkpoint.status === "starting";
    const started = checkpoint.status === "started";
    const canStart = typeof message.assignmentId === "string" && !starting && !started;
    return `<section class="human-loop-card recovery-card"><b>可从检查点继续</b><p>原 Run 已因执行权丢失而失败。继续会创建新的子 Run，并复用已确认的 Plan、证据与上下文；不会复活或直接重放旧 Action。</p>${canStart ? `<button type="button" class="human-loop-submit" data-checkpoint-start="${message.id}">从检查点启动</button>` : ""}<small class="human-loop-error" aria-live="polite">${starting ? "正在创建新的子 Run…" : started ? "已从该检查点创建新 Run。" : ""}</small></section>`;
  }
  const recovery = message.recovery;
  if (!recovery || (recovery.status !== "required" && recovery.status !== "advancing")) return "";
  return `<section class="human-loop-card recovery-card"><b>正在迁移旧恢复状态</b><p>Runtime 会自动修复 Assessment 边界；若执行权已经丢失，则会终止原 Run 并生成可启动的新检查点。</p></section>`;
}

async function startFromCheckpoint(messageId) {
  const conversation = activeConversation();
  const assistant = [...(conversation?.messages || [])].find((message) => message.id === messageId);
  if (!conversation || !assistant?.assignmentId || assistant.checkpoint?.status === "starting" || runState.activeByConversation.has(conversation.id)) return;
  const tenantId = $("tenant-id").value.trim();
  const userId = $("user-id").value.trim();
  const activeRun = { assignmentId: null, abortController: null, submitAbortController: null, submitTimedOut: false, submitTimeout: null, assistant };
  runState.activeByConversation.set(conversation.id, activeRun);
  assistant.checkpoint = { ...assistant.checkpoint, status: "starting" };
  assistant.status = "running";
  assistant.error = undefined;
  assistant.completedAt = undefined;
  saveSessions(); render(); setStatus("正在从检查点创建新的 Run", "running");
  try {
    const response = await fetch(`${api}/v1/assignments/${encodeURIComponent(assistant.assignmentId)}/checkpoint/start`, {
      method: "POST",
      headers: { "x-tenant-id": tenantId, "x-user-id": userId },
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok || !body?.assignment?.id) throw new Error(body?.error || `HTTP ${response.status}`);
    activeRun.assignmentId = body.assignment.id;
    assistant.assignmentId = body.assignment.id;
    assistant.runtimeId = body.assignment.runtimeId || assistant.runtimeId;
    assistant.checkpoint = { ...assistant.checkpoint, status: "started", childRunId: body.run?.remoteRunId };
    assistant.events = [];
    assistant.plan = [];
    setVolatile(assistant, "detailEvents", []);
    saveSessions(); render();
    await streamAssignment(activeRun.assignmentId, conversation, assistant, tenantId, userId, activeRun);
  } catch (error) {
    if (activeRun.assignmentId) {
      if (error?.name !== "AbortError") setStatus("观察连接中断，已启动的 Run 未被停止", "error");
    } else {
      assistant.status = "failed";
      assistant.checkpoint = { ...assistant.checkpoint, status: "available" };
      assistant.error = `从检查点启动失败：${error instanceof Error ? error.message : String(error)}`;
      assistant.text = assistant.error;
      completeAssistantMessage(assistant);
      setStatus(assistant.error, "error");
    }
  } finally {
    if (runState.activeByConversation.get(conversation.id) === activeRun) runState.activeByConversation.delete(conversation.id);
    saveSessions(); render();
  }
}

async function submitHumanLoop(messageId, request, value) {
  const conversation = activeConversation();
  const assistant = (conversation?.messages || []).find(message => message.id === messageId);
  if (!assistant || assistant.humanLoop?.id !== request.id || assistant.humanLoop?.revision !== request.revision) throw new Error("这个问题已发生变化，请等待同步。");
  const path = `/v1/assignments/${encodeURIComponent(assistant.assignmentId)}/human-loop/${encodeURIComponent(request.id)}/respond`;
  const init = { method: "POST", headers: { "content-type": "application/json", "x-tenant-id": $("tenant-id").value.trim(), "x-user-id": $("user-id").value.trim() }, body: JSON.stringify({ value, expectedRevision: request.revision }) };
  const response = await fetch(`${api}${path}`, init);
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || `HTTP ${response.status}`); error.status = response.status;
    if (response.status === 409) {
      const sync = refreshHumanLoop(assistant.assignmentId, assistant, $("tenant-id").value.trim(), $("user-id").value.trim());
      void sync.then(() => render()).catch(() => {});
    }
    throw error;
  }
  assistant.humanLoopHistory = [...(assistant.humanLoopHistory || []), { request, value, respondedAt: Date.now() }];
  if (assistant.humanLoop?.id === request.id && assistant.humanLoop.revision === request.revision) assistant.humanLoop = undefined;
  saveSessions(); render(); setStatus("已收到你的回答，继续执行", "running");
}

function completeAssistantMessage(assistant, event) {
  if (numberValue(assistant?.completedAt) !== undefined) return;
  assistant.completedAt = numberValue(event?.createdAt) ?? Date.now();
}

function projectPlanStatuses(plan, events, runStatus) {
  if (!Array.isArray(plan) || plan.length === 0) return [];
  const statuses = new Map();
  for (const event of events || []) {
    const stepId = stringValue(event?.data?.stepId);
    const status = event?.type === "plan.step.started" ? "running" : event?.type === "plan.step.completed" ? "completed" : event?.type === "plan.step.failed" ? "failed" : undefined;
    if (stepId && status) statuses.set(stepId, status);
  }
  return plan.map((step) => {
    const observedStatus = statuses.has(step?.id) ? statuses.get(step.id) : step?.status;
    return { ...step, status: terminalAwarePlanStepStatus(observedStatus, runStatus) };
  });
}

function renderPendingAttachments(conversation) {
  const container = $("pending-attachments");
  const attachments = pendingAttachments(conversation);
  const uploads = uploadCount(conversation.id);
  const failures = runState.uploadFailuresByConversation.get(conversation.id) || [];
  const error = $("attachment-error");
  error.hidden = failures.length === 0;
  error.textContent = failures.join("\n");
  container.hidden = attachments.length === 0 && uploads === 0;
  container.innerHTML = `${attachments.map((attachment) => renderAttachmentChip(attachment, true)).join("")}${uploads > 0 ? `<span class="source-chip muted"><span class="file-icon" aria-hidden="true"><span></span></span><span>上传中 ${uploads}</span></span>` : ""}`;
  container.querySelectorAll("[data-remove-attachment]").forEach((button) => button.addEventListener("click", () => removePendingAttachment(conversation, button.dataset.removeAttachment)));
}

function renderAttachmentChip(attachment, removable = false) {
  const name = typeof attachment?.originalName === "string" ? attachment.originalName : "未命名文件";
  const size = typeof attachment?.byteSize === "number" ? `<small>${formatBytes(attachment.byteSize)}</small>` : "";
  const remove = removable && typeof attachment?.id === "string" ? `<button type="button" data-remove-attachment="${escapeHtml(attachment.id)}" aria-label="移除 ${escapeHtml(name)}">×</button>` : "";
  return `<span class="source-chip ${removable ? "" : "msg-source-chip"}" title="${escapeHtml(name)}"><span class="file-icon" aria-hidden="true"><span></span></span><span>${escapeHtml(name)}</span>${size}${remove}</span>`;
}
function renderArtifacts() {
  const conversation = activeConversation();
  const messages = conversation?.messages || [];
  const selectedAssistant = selectedAssistantMessage(conversation, messages);
  const previewAssistant = inlineArtifactPreview
    ? messages.find((message) => message.role === "assistant" && message.id === inlineArtifactPreview.assistantId)
    : undefined;
  const assistant = previewAssistant || selectedAssistant;
  const artifacts = Array.isArray(assistant?.artifacts) ? assistant.artifacts : [];
  const selected = inlineArtifactPreview && inlineArtifactPreview.assistantId === assistant?.id
    ? artifacts.find((artifact) => artifact.id === inlineArtifactPreview.artifactId)
    : undefined;
  $("artifact-title").textContent = selected ? selected.name || selected.path || "产物预览" : "产物预览";
  $("artifact-subtitle").textContent = selected ? `${selected.mimeType || "文件"} · ${formatBytes(selected.bytes)}` : artifacts.length ? `本轮有 ${artifacts.length} 个产物` : "选择回复中的产物进行预览";
  $("artifact-download").hidden = !selected;
  $("artifact-fullscreen").hidden = !selected;
  const previewHost = $("artifact-inline-preview");
  const emptyHost = $("artifact-empty");
  if (!previewHost || !emptyHost) return;
  if (!inlineArtifactPreview || inlineArtifactPreview.assistantId !== assistant?.id || !artifacts.some((artifact) => artifact.id === inlineArtifactPreview.artifactId)) {
    previewHost.hidden = true;
    updateArtifactPreviewMarkup(previewHost, "");
    emptyHost.hidden = true;
    return;
  }
  previewHost.hidden = false;
  const previewMarkup = inlineArtifactPreview.loading
    ? `<div class="artifact-inline-loading">正在生成预览…</div>`
    : (inlineArtifactPreview.html || `<div class="artifact-inline-loading">暂无预览内容</div>`);
  updateArtifactPreviewMarkup(previewHost, previewMarkup);
  emptyHost.hidden = true;
}

async function openSelectedArtifactFullscreen() {
  const conversation = activeConversation();
  const assistant = (conversation?.messages || []).find((message) => message.role === "assistant" && message.id === inlineArtifactPreview?.assistantId)
    || selectedAssistantMessage(conversation);
  const artifactId = inlineArtifactPreview?.artifactId;
  const artifact = (assistant?.artifacts || []).find((item) => item.id === artifactId);
  if ((!assistant?.assignmentId && !assistant?.localRunId) || !artifact) return;
  showArtifactDialog(assistant, artifact);
}

function showArtifactDialog(assistant, artifact) {
  const { endpoint, headers } = artifactTransport(assistant, artifact);
  openArtifactPreview({
    artifact,
    fetchBytes: () => fetchBytes(endpoint, headers).then((response) => response.blob()),
    fetchStructuredPreview: () => fetchStructuredPreview(endpoint, headers),
    maximized: true,
  });
}

async function downloadArtifact(artifactId, assistantId) {
  const assistant = (activeConversation()?.messages || []).find((message) => message.role === "assistant" && message.id === assistantId) || selectedAssistantMessage(activeConversation());
  if (!assistant?.assignmentId && !assistant?.localRunId) return;
  const artifact = (assistant.artifacts || []).find((item) => item.id === artifactId);
  if (!artifact) return;
  const transport = artifactTransport(assistant, artifact);
  const response = await fetch(transport.endpoint(), { headers: transport.headers() });
  if (!response.ok) return;
  const blob = await response.blob(); const link = document.createElement("a"); link.href = URL.createObjectURL(blob); link.download = response.headers.get("content-disposition")?.split("filename*=UTF-8''")[1] ? decodeURIComponent(response.headers.get("content-disposition").split("filename*=UTF-8''")[1]) : "artifact"; link.click(); URL.revokeObjectURL(link.href);
}

async function previewArtifact(artifactId, assistantId) {
  const assistant = (activeConversation()?.messages || []).find((message) => message.role === "assistant" && message.id === assistantId) || selectedAssistantMessage(activeConversation());
  if (!assistant?.assignmentId && !assistant?.localRunId) return;
  const artifact = (assistant.artifacts || []).find((item) => item.id === artifactId);
  if (!artifact || artifact.previewable === false) return;
  if (window.matchMedia("(max-width: 1360px)").matches) return showArtifactDialog(assistant, artifact);
  const { endpoint, headers } = artifactTransport(assistant, artifact);
  artifactPanelOpen = true;
  inlineArtifactPreview = { assistantId: assistant.id, artifactId, loading: true };
  render();
  try {
    const mode = artifactPreviewMode(artifact);
    let html;
    if (mode === "structured") {
      html = renderStructuredPreview(await fetchStructuredPreview(endpoint, headers), renderMarkdown);
    } else {
      const response = await fetchBytes(endpoint, headers);
      if (inlineArtifactPreviewUrl) URL.revokeObjectURL(inlineArtifactPreviewUrl);
      inlineArtifactPreviewUrl = URL.createObjectURL(await response.blob());
      html = renderBlobPreview(mode, inlineArtifactPreviewUrl, artifact.name || artifact.path || "产物");
    }
    inlineArtifactPreview = { assistantId: assistant.id, artifactId, html };
  } catch (error) {
    inlineArtifactPreview = { assistantId: assistant.id, artifactId, html: `<div class="artifact-inline-error">${escapeHtml(error instanceof Error ? error.message : "无法生成预览")}</div>` };
  }
  render();
}

function artifactTransport(assistant, artifact) {
  if (assistant.assignmentId) {
    return {
      endpoint: (suffix = "") => `${api}/v1/assignments/${encodeURIComponent(assistant.assignmentId)}/artifacts/${encodeURIComponent(artifact.id)}${suffix}`,
      headers: () => ({ "x-tenant-id": $("tenant-id").value.trim(), "x-user-id": $("user-id").value.trim() }),
    };
  }
  throw new Error("产物没有可访问的数据面");
}

async function fetchBytes(endpoint, headers, signal) {
  const response = await fetch(endpoint(), { headers: headers(), signal });
  if (!response.ok) throw new Error(`无法读取产物（HTTP ${response.status}）`);
  return response;
}

async function fetchStructuredPreview(endpoint, headers) {
  const response = await fetch(endpoint("/preview"), { headers: headers() });
  if (!response.ok) throw new Error(`无法生成预览（HTTP ${response.status}）`);
  return await response.json();
}


function planStepLabel(status) { return status === "completed" ? "已完成" : status === "running" ? "执行中" : status === "failed" ? "失败" : status === "cancelled" ? "已取消" : "等待执行"; }
function recordValue(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : undefined; }
function stringValue(value) { return typeof value === "string" && value.trim() ? value : undefined; }
function numberValue(value) { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function formatMessageTime(timestamp) {
  const value = numberValue(timestamp);
  if (value === undefined) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function formatConversationDuration(startedAt, completedAt) {
  const start = numberValue(startedAt);
  const end = numberValue(completedAt);
  if (start === undefined || end === undefined) return "";
  const seconds = Math.max(0, end - start) / 1000;
  if (seconds <= 60) return `${seconds.toFixed(1)} 秒`;
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)} 分 ${((tenths % 600) / 10).toFixed(1)} 秒`;
}
function formatDuration(ms) { if (typeof ms !== "number") return ""; if (ms < 1000) return `${Math.round(ms)} ms`; const seconds = ms / 1000; return seconds < 60 ? `${seconds.toFixed(seconds < 10 ? 1 : 0)} s` : `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`; }
function formatBytes(bytes) { if (typeof bytes !== "number") return "大小未知"; if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / (1024 * 1024)).toFixed(1)} MB`; }
function setStatus(text, tone = "") { $("runtime-status").innerHTML = `<i class="status-dot"></i> ${escapeHtml(text)}`; $("runtime-status").className = `status-pill ${tone}`; }
function formatText(text) { return escapeHtml(text).replace(/\n/g, "<br />"); }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char])); }
async function call(path, body, signal) {
  const response = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal === undefined ? {} : { signal }) });
  const parsed = await response.json();
  if (!response.ok) throw Object.assign(new Error(parsed.error || `HTTP ${response.status}`), typeof parsed.code === "string" ? { code: parsed.code } : {});
  return parsed;
}
async function toBase64(file) { const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary); }
