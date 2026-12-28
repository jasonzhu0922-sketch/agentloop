# Resolver open file format semantics

When the user asks for a file without specifying its encoding or semantic
family, Resolver records the file purpose and `format: null`. It omits
`kind`. Runtime carries that open target through planning, admission,
execution, candidate selection, and terminal delivery. The delivered file's
observed format does not rewrite the user's request.

Resolver records a `kind` only when the user explicitly requests or retains a
semantic family. A concrete requested `format` may let Runtime derive its
family deterministically. `generic_file` remains a Runtime-owned family for
formats such as ZIP that do not belong to a specialized family. It is not a
catch-all for a Resolver that lacks a format decision.

An open format leaves file existence, registration, version, source, count,
and formal delivery checks intact. Explicit family and encoding constraints
continue to use the existing strict target matcher. Input formats and
recommendations do not become output constraints.

The migration changes the Resolver file item contract and canonical target
types together. Existing stored targets retain their recorded constraints.
No URL, download, browser, or PDF-specific Resolver behavior is introduced.

Validation for this change passed the AgentLoop TypeScript check and 698
focused kernel tests. A read-only replay of the archived registration and
candidate-selection receipts matched the registered PDF to an open target.
Source-only type checks passed for Multi Runtime, Desktop, Local Runtime,
Resolver Default, Planner Default, and data-agent against an isolated
candidate kernel build. The complete downstream test-project type check still
resolves some fixture imports through the workspace's existing generated
`packages/agentloop/dist`, producing duplicate old/new nominal type errors.
No runtime restart, deployment, or new model Run was performed.
