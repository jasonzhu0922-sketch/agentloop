# AgentLoop browser control · Vercel agent-browser

Current Desktop backend: pinned **agent-browser 0.45.1**, a Desktop-adapted Skill based on its version-matched official workflow, a host-managed dedicated Chrome, and the standard Runtime executor. AgentLoop remains the sole model decision maker. browser-use and ego lite are standby research routes; this package never falls back to them.

```sh
npm install
npm run build:browser
npm run start:desktop
```

Desktop prestart builds this package. The development and packaged entrypoints resolve the installed platform binary and a trusted local Chrome. To select a nonstandard installation, set `AGENTLOOP_BROWSER_CHROME` to its absolute executable path. The old `AGENTLOOP_BROWSER_USE_PYTHON` / `AGENTLOOP_BROWSER_USE_CHROME` configuration does not select the current backend. Browser automation no longer needs a separate Python environment; other Desktop tools retain their own environment contracts.

In Desktop, enable **设置 → 浏览器控制** and save. The account host launches dedicated Chrome and reconnects after unexpected transport loss. New Runs acquire current tools and Skill bindings without restarting the Runtime. Reconnection starts a fresh session and never replays browser actions. Previously issued tools remain fenced by their original revision. Manual disconnect pauses automatic recovery. Logout and disabling browser control revoke access and cancel retries. Launch failures appear in settings and capability metadata.

Leave the site list empty to allow all HTTP(S) websites or restrict Document navigation to exact origins (scheme, hostname and port). Changing scope fences old tools immediately. The account retains its saved settings and prepares a dedicated Chrome on login when enabled.

The host contribution supplies standard `RuntimeTool` objects and the Desktop-adapted Skill package to the existing SkillService. Live commands use `browser_command` and PNG captures use `browser_screenshot`. Executable paths, session names, socket directories and capture files are Runtime-owned. Host commands transport model parameters as version-checked JSON request data through a fixed Node bridge and the standard sandbox. JS predicates and selectors are not mistaken for filesystem arguments. No shell, arbitrary host code, cookies/storage commands, profile changes, provider switches, or CLI chat are exposed.

Desktop supplies the current Local Runtime's authorized Result reader. Only hosts providing this reader expose `browser_find_html` under `browser_observe`. Select the original `get html` resultId and literal text. A search operates on the stored HTML, including text split by markup or entities. It ignores case, whitespace, head, scripts, styles, template and noscript. Matches can span adjacent nodes or include CSS-hidden text. The previews and bounded ancestor paths are untrusted navigation hints. They cannot establish visibility, coverage or current page state.

Use a match or ancestor's zero-based UTF-16 `characterOffset` with `read_result` and the original `/data/html` pointer. A page contains up to four non-overlapping matches. Pass `nextOffset` as the match index for the next page. The parser rejects nesting deeper than 512 or more than 200,000 nonempty text fragments. For programmatic processing, `materialize_result_json` can write the selected original Results to an authorized workspace bundle. These operations do not repeat the browser command.

Exact-origin enforcement is a Document navigation guard over CDP, including redirects and newly created page/iframe targets. It deliberately permits page subresources and is not an OS/network firewall. Permissions are independently checked against the current grant and resource revision. The powerful underlying browser connection remains a trusted executor resource.

PNG capture first writes inside the component's private capture directory, then uses the generic `ComputerExecutor.writeBinaryFile` in the current Run workspace. Normal registration, immutable versions, archive readback and terminal delivery still apply. `nativeImageProvided:false` means the model receives text observations and receipts, not native image pixels. Capture records URL stability; it does not assert an immutable DOM version.

```sh
AGENT_BROWSER_TEST_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm run test:browser
```

The live tests use new dedicated browsers and local fixture pages only. Daily Chrome attachment, existing login reuse, native image messages, Windows execution, cross-platform offline installers and signed release installation remain separate acceptance work. See the [Desktop integration checks](../../docs/desktop-agent-browser-integration.md) for the merged implementation.

The host guide is served by `browser_command skills get core` from the same command contract as preflight validation. It deliberately describes only this binding, while the original upstream Skill and references remain in the dependency for provenance. `find` requires a locator and action; `get text/html` requires a selector. Bounded CLI errors are returned through the normal tool result path so Execution can repair locally.
