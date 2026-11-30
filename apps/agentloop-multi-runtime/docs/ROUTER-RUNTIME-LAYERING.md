# Router / Runtime layering

The cloud deployment has separate Router and Runtime Host execution boundaries:

```text
router-api -> router-service -> RuntimeControlPort
                              `-> HttpRuntimeControl -> Runtime Host API/Service

Runtime Host Service -> RuntimeHostRunPort -> AgentLoop kernel
```

## Router

`router/api` owns browser and private Host HTTP transport. It authenticates requests,
decodes DTOs, and projects responses. It does not own scheduling state or
Runtime execution.

`router/service` owns Task and Assignment orchestration, Runtime selection,
dispatch idempotency, reconciliation, and Router-side Run projections. It
depends on `ControlPlaneRepository` and `RuntimeControlPort`, not SQL or the
AgentLoop kernel.

`router/runtime-control` adapts the transport-neutral Runtime control port to
Cloud Runtime HTTP connections. These are
outbound transport adapters, not Router API business logic.

## Runtime Host and Desktop

`runtime-host/api` is a private Router-to-Host HTTP API. `runtime-host/service`
owns admission and Run projections, while `RuntimeHostRunPort` is the only
boundary into the AgentLoop kernel.

Desktop owns device execution through `@zhujun/agentloop-local-runtime`. The former Local Agent API, pairing and WebSocket control adapter have retired. Future remote control must target an explicitly authorized Desktop, and is not implemented by the cloud Router today.

## Dependency rules

- API -> Service; API does not write persistence directly.
- Router Service -> control-plane ports and Runtime control ports.
- Runtime Host -> shared protocol contracts; neither imports Router
  application code.
- Runtime execution state remains Host owned. Router stores only
  Assignment, liveness, and neutral Run projections.
- Local paths and credentials never cross the shared Router/Runtime protocol.

The process boundaries use only the explicit names `RouterService`,
`RuntimeHostService`, `HttpRuntimeControl`, and
`RuntimeControlPort`; no legacy class aliases are exported.
