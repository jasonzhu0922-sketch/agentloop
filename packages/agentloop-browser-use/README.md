# AgentLoop browser-use plugin (development candidate)

Optional Desktop browser execution, with one decision maker: AgentLoop. Uses pinned browser-use **0.13.14** Page/Element actors and cdp-use **1.4.5**. It does not construct Agent, BrowserSession, another LLM, a shared browser-harness daemon, or a profile-copy service.

Verified: macOS arm64, Python 3.12.8, Chrome 159.0.8154.113, a dedicated temporary profile and local fixture pages. A real Bailian DS flash Run through the Desktop host and its isolated Local Runtime completed browser interaction, PNG registration and formal delivery; reopening/readback decoded the identical registered version. See `docs/desktop-browser-use-bailian-ds-validation-20261228.md`. Ordinary daily Chrome attachment, native image input, Windows/other macOS architectures and production installers are **not verified**. The Desktop UI currently offers dedicated Chrome only. The package's explicit attached-resource API is experimental and requires a local browser websocket, selected tab IDs and exact origins; Desktop does not expose it yet.

## Build and development setup

Browser Python is **separate** from Desktop's normal Python environment: their Pillow/MCP/Anthropic requirements conflict. Do not install this lock into the normal Desktop or kernel environment.

```sh
npm run build:kernel
npm run build:browser-use
uv venv --python /absolute/path/to/python3.12 /absolute/path/to/browser-component
uv pip sync --python /absolute/path/to/browser-component/bin/python --require-hashes packages/agentloop-browser-use/requirements/macos-arm64-py312.lock
```

The trusted development host reads `AGENTLOOP_BROWSER_USE_PYTHON` and `AGENTLOOP_BROWSER_USE_CHROME` as absolute executable entry paths. Keep the virtual environment entry, even when it is a symlink; the host verifies its target. These paths are never model arguments or renderer settings. Use a new Desktop development data directory for testing; no running Desktop is replaced by this implementation.

In Desktop: **设置 → 浏览器控制**. Enable, enter exact allowed site origins (scheme + host + optional port), save, then explicitly start/connect the dedicated Chrome. Stop and start the intended Runtime using its existing lifecycle controls to apply the tools; active Run restrictions remain in force. Saving a changed scope revokes the old connection. Disabling takes effect immediately, closes this dedicated Chrome, and invalidates old tool objects. Reenable/reconnect requires a new Runtime contribution; old Run bindings are never revived. Logout disconnects immediately. Reopening preserves the preference, not the connection.

`tools()` is a host contribution of standard RuntimeTool objects. Capability metadata and schemas have one source. Every call checks the current resource revision, account, kernel grant, tab and origin; conflicting actions fail as busy instead of being replayed. The Worker has bounded stdio frames, an allowlisted environment, no inherited credentials, no default .env loading, no raw third-party logs and no automatic action retry. It uses fixed trusted DOM reads, not model-supplied eval. Native password/file inputs are excluded from observations. Site enforcement is an adapter restriction on a powerful CDP connection, not Chrome isolation from other same-user processes.

Current tools: list/select/open/close tabs; observe; navigate/back/reload; click/fill/named key/scroll; document-complete wait; viewport/element PNG. Main-document text and up to 80 controls are bounded and explicitly partial. iframe/shadow DOM, full-page capture, dropdown selection, uploads/downloads and dialogs are not claimed. A complete document load is not proof of business rendering.

The host supplies a controlled binary writer. Screenshots use existing workspace file revisions and normal Runtime work-product/registration/delivery contracts. The Worker never chooses a host workspace path. Image bytes/base64 stay inside bounded IPC and host file writing; the model receives a text receipt, **not native image input**.

## Verification

```sh
npm run test:browser-use
BROWSER_USE_TEST_PYTHON=/absolute/path/to/browser-component/bin/python BROWSER_USE_TEST_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm run test:browser-use
```

The second command launches only dedicated test Chrome instances and local fixture servers. Real tests are opt-in so disabled/missing-plugin tests do not start a browser. See `docs/desktop-browser-use-plugin-results-20261228.md` for exact evidence and remaining acceptance gates.
