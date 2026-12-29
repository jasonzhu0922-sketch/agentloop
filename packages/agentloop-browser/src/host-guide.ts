import { browserCommandGuide } from './command-contract.ts';
export function desktopBrowserGuide(version:string):string {
  return `# agent-browser core · Desktop binding ${version}

Use browser_command with {command,args}; each args item is one CLI token. This guide adapts the installed official snapshot/ref workflow to this host. Runtime owns connection and session state. Workspace shell commands do not use this bound session.

Observe and act:
1. Open the requested URL, then observe the relevant page region. Match the requested object in that page before following links: a title may link to a broader product, while its adjacent values are already the requested source. snapshot without -i includes visible text; -i limits observation to interactive elements. Use --selector to focus on a region, and get text <selector> to read visible noninteractive values. Preserve source context and coverage.
2. Use current @eN refs or selectors for actions. After navigation or page changes, observe again before reusing refs. find needs a locator AND an action, e.g. ["text","Submit","click"] or ["role","heading","text","--name","Prices"].
3. Wait for the expected visible content or a page condition after an action. A navigation response alone does not establish that asynchronous data, images or video are ready. Before capture, inspect relevant content; disclose any rendering limitation you cannot verify. The model receives text observations, not screenshot pixels.
4. Distinguish downloading an identified source file from saving displayed data as a file. An acquisition verb alone does not establish that an original downloadable file exists. When the requested object is displayed data and a file is requested, use the authorized workspace writer or selected document Skill to save the observed values, source and scope; accurately label it as an export of displayed data. Preserve original-file requirements when the user actually specifies one. Ask a focused question only if competing objects or scopes remain unresolved.
5. Deliver the user's requested content using the acquired results. Reading a value is not yet a user-facing answer. For files use browser_screenshot and the existing artifact registration/delivery tools.

Examples (browser_command arguments):
{"command":"snapshot","args":["--selector","main"]}
{"command":"get","args":["text","body"]}
{"command":"fill","args":["@e2","example"]}
{"command":"wait","args":["--text","Received!"]}
{"command":"wait","args":["--fn","Array.from(document.images).every(i=>i.complete)"]}

For screenshot use browser_screenshot {path:"capture.png",fullPage:false}. Only listed operations are available; browser-native file download, host scripts, cookies/profile changes and other upstream CLI features are not part of this binding. Report a concrete capability gap when the request requires one.

Supported syntax (after command):
${browserCommandGuide()}

A long result remains available through read_result. Copy its resultId and navigation pointers; select text ranges from /data/snapshot or /data/text rather than a large refs object. Partial reads are not proof of complete coverage. Use the prepared guide directly instead of repeatedly reloading it.
`;
}
