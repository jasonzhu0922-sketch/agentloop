# AgentLoop browser control · Vercel agent-browser

Current Desktop backend: pinned **agent-browser 0.45.1**, a Desktop-adapted Skill based on its version-matched official workflow, a host-managed dedicated Chrome, and the standard Runtime executor. AgentLoop remains the sole model decision maker. browser-use and ego lite are standby research routes; this package never falls back to them.

```sh
npm install
npm run build:browser
npm run start:desktop
```

Desktop prestart builds this package. The development and packaged entrypoints resolve the installed platform binary and a trusted local Chrome. To select a nonstandard installation, set `AGENTLOOP_BROWSER_CHROME` to its absolute executable path. The old `AGENTLOOP_BROWSER_USE_PYTHON` / `AGENTLOOP_BROWSER_USE_CHROME` configuration does not select the current backend. Browser automation no longer needs a separate Python environment; other Desktop tools retain their own environment contracts.

In Desktop, enable **设置 → 浏览器控制**, save, connect the dedicated Chrome, and apply it by restarting an idle Runtime using its existing lifecycle controls. Leave the site list empty to allow all HTTP(S) websites; populate it to restrict Document navigation to exact origins (scheme, hostname and port). Browser resources are account-owned. Changing scope or disabling fences old tools immediately. Reconnect never revives an old Run's binding. A new connection requires a new Runtime contribution. Existing settings persist. After service restart, the authenticated account prepares a new dedicated Chrome before creating its managed Runtimes when browser control is enabled. This does not attach daily Chrome or revive old Run grants. Preparation failure is exposed as unavailable capability metadata and in browser settings; unrelated account functions remain usable. Logout and explicit disconnect still revoke the current connection.

The host contribution supplies standard `RuntimeTool` objects and the Desktop-adapted Skill package to the existing SkillService. New Runs use `browser_command` and `browser_screenshot`. Executable paths, session names, socket directories and capture files are Runtime-owned. Host commands transport model parameters as version-checked JSON request data through a fixed Node bridge and the standard sandbox. JS predicates and selectors are not mistaken for filesystem arguments. No shell, arbitrary host code, cookies/storage commands, profile changes, provider switches, or CLI chat are exposed.

Exact-origin enforcement is a Document navigation guard over CDP, including redirects and newly created page/iframe targets. It deliberately permits page subresources and is not an OS/network firewall. Permissions are independently checked against the current grant and resource revision. The powerful underlying browser connection remains a trusted executor resource.

PNG capture first writes inside the component's private capture directory, then uses the generic `ComputerExecutor.writeBinaryFile` in the current Run workspace. Normal registration, immutable versions, archive readback and terminal delivery still apply. `nativeImageProvided:false` means the model receives text observations and receipts, not native image pixels. Capture records URL stability; it does not assert an immutable DOM version.

```sh
AGENT_BROWSER_TEST_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm run test:browser
```

The live tests use new dedicated browsers and local fixture pages only. Daily Chrome attachment, existing login reuse, native image messages, Windows execution, cross-platform offline installers and signed release installation remain separate acceptance work. See the [Desktop integration checks](../../docs/desktop-agent-browser-integration.md) for the merged implementation.

The host guide is served by `browser_command skills get core` from the same command contract as preflight validation. It deliberately describes only this binding, while the original upstream Skill and references remain in the dependency for provenance. `find` requires a locator and action; `get text/html` requires a selector. Bounded CLI errors are returned through the normal tool result path so Execution can repair locally.
