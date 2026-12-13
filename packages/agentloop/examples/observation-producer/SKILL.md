---
name: neutral-observer
description: Acquire scoped neutral records
---
Use the declared execute interface.

This neutral example preserves lexical JSON values, including empty arrays and
large integers. Its producer owns acquisition/cache and publication; Runtime
owns dependency capture and observation identity.

The existing executable alias mechanism must map `fixture-node` to the host's
Node executable. No observation callback is needed in RunService. Pass a JSON
request matching `agentloop.executors.json`, an existing
`@workspace/source.json`, and an output such as `@workspace/check3.json`.
Load the Skill before calling its named action under the ordinary command grant.

From the AgentLoop repository, the executable regression is:

```sh
node --test packages/agentloop/tests/context-observation-identity.test.ts
```

It uses an isolated workspace and actual named Skill → command → Action/Result
execution, then verifies compaction, duplicate publication and event replay.
