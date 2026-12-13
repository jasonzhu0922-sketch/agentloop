"""Private Unix socket adapter for the installed XAgent MCP executor."""

import asyncio
from contextlib import suppress
from importlib import import_module
import json
import os
from pathlib import Path
import re
from uuid import uuid4

FRAME_LIMIT = 1024 * 1024
HOLDER_FIELDS = {"runtime_instance_id", "runtime_generation", "worker_id", "fencing_token"}


class Rejected(Exception):
    pass


def run_identity_api():
    module = 'xagent.shared.security.run_identity'
    try:
        return import_module(module)
    except ModuleNotFoundError as error:
        if error.name != module:
            raise
        return import_module('xagent.shared.security.connector_execution')


def required_secret(name):
    value = Path(os.environ[f"{name}_FILE"]).read_text().strip()
    if not value:
        raise ValueError("Missing service credential")
    return value


async def read_frame(reader):
    raw = await asyncio.wait_for(reader.readline(), timeout=180)
    if not raw:
        return None
    if len(raw) > FRAME_LIMIT or not raw.endswith(b"\n"):
        raise Rejected("FRAME_INVALID")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise Rejected("FRAME_INVALID")
    return data


async def send(writer, payload):
    data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode() + b"\n"
    if len(data) > FRAME_LIMIT:
        value = payload.get("value", {})
        data = json.dumps({"status": "failed", "code": "MCP_RESULT_TOO_LARGE", "tools": [],
                           "value": {k: value[k] for k in ("invocation_id", "outcome", "receipt_status") if k in value}}).encode() + b"\n"
    writer.write(data)
    await asyncio.wait_for(writer.drain(), timeout=8)


def parse_open(frame):
    if set(frame) != {"op", "run_id", "snapshot_ref", "holder"} or frame["op"] != "open":
        raise Rejected("FRAME_INVALID")
    run_id, scope, holder = frame["run_id"], frame["snapshot_ref"], frame["holder"]
    if (not isinstance(run_id, str) or not re.fullmatch("[0-9a-f]{32}", run_id)
            or not isinstance(scope, str) or not re.fullmatch("[0-9a-f]{64}", scope)
            or not isinstance(holder, dict) or set(holder) != HOLDER_FIELDS
            or not isinstance(holder["runtime_instance_id"], str) or not holder["runtime_instance_id"].startswith("runtime-loop-")
            or not isinstance(holder["worker_id"], str) or not holder["worker_id"]
            or any(type(holder[key]) is not int or holder[key] < 1 for key in ("fencing_token", "runtime_generation"))):
        raise Rejected("RUN_BINDING_INVALID")
    return run_id, scope, holder


async def checkout(http, hub, credential, claim):
    run_id, scope, holder = claim
    response = await http.post(
        f"{hub}/internal/v1/runs/{run_id}/execution-grants",
        headers={"X-Runtime-Authorization": credential, "Idempotency-Key": uuid4().hex},
        json={**holder, "snapshot_ref": scope, "checkout": True},
    )
    if response.status_code != 200:
        raise Rejected("RUN_AUTHORIZATION_DENIED")
    grant = response.json()
    run = grant["worker_checkout"]
    if (grant.get("agent_code") != "loop" or grant.get("run_id") != run_id or grant.get("snapshot_ref") != scope
            or run.get("id") != run_id or run.get("agent_code") != "loop" or run.get("status") != "running"
            or run.get("scope_hash") != scope or any(run.get(key) != value for key, value in holder.items())):
        raise Rejected("RUN_AUTHORIZATION_DENIED")
    return run


async def execute_while_connected(reader, gateway, invocation):
    operation = asyncio.create_task(gateway.invoke(invocation))
    disconnected = asyncio.create_task(reader.read(1))
    try:
        done, _ = await asyncio.wait((operation, disconnected), return_when=asyncio.FIRST_COMPLETED)
        if disconnected in done:
            raise ConnectionResetError("MCP client disconnected")
        return await operation
    finally:
        for task in (operation, disconnected):
            if not task.done():
                task.cancel()
        await asyncio.gather(operation, disconnected, return_exceptions=True)


async def handle(reader, writer, resources, http, hub, credential):
    try:
        first = await read_frame(reader)
        if first is None:
            return
        from xagent.runtime.mcp_runtime import claim_mcp_executor
        from xagent.runtime.web_adapter.host import build_runtime_request
        from xagent.runtime.web_adapter.ports import WebSecurityPolicyPort
        from xagent.runtime.web_adapter.tool_gateway import CatalogBoundToolGateway
        from xagent_runtime_kernel.ports import RuntimePorts
        from xagent_runtime_kernel.tool.catalog import ToolInvocationRequest
        from xagent_runtime_kernel.tool.gateway import RuntimeToolGateway

        claim = parse_open(first)
        holder = claim[2]
        fence = {"worker_id": holder["worker_id"], "fencing_token": holder["fencing_token"]}
        run = await checkout(http, hub, credential, claim)
        identity_api = run_identity_api()
        identity = identity_api.execution_identity_from_run(run, **fence)
        request = build_runtime_request(run, **fence)
        with identity_api.execution_identity_scope(identity):
            async with claim_mcp_executor(resources, run, request, **fence) as executor:
                if executor is None:
                    raise Rejected("MCP_RUN_NOT_AUTHORIZED")
                ports = RuntimePorts(
                    cancellation=None, checkpoint=None, event_sequence=None,
                    tools=executor, tool_catalog=executor, security=WebSecurityPolicyPort(request),
                )
                gateway = CatalogBoundToolGateway(
                    gateway=RuntimeToolGateway(request, ports), catalog=executor,
                    request=request, mcp_executor=executor,
                )

                def snapshot():
                    entries = executor.model_snapshot(request.execution_ref, request.actor)
                    return {descriptor.name: (descriptor, description) for descriptor, description in entries}

                def tools(visible):
                    return [{"name": name, "input_schema": descriptor.input_schema, "description": description,
                             "server_id": descriptor.provider_id, "read_only": descriptor.risk_level == "low"}
                            for name, (descriptor, description) in visible.items()]

                visible = snapshot()
                await send(writer, {"status": "opened", "tools": tools(visible)})
                for _ in range(12):
                    frame = await read_frame(reader)
                    if frame is None:
                        return
                    if (set(frame) != {"op", "name", "parameters", "call_id"} or frame["op"] != "invoke"
                            or not isinstance(frame["parameters"], dict) or not isinstance(frame["name"], str)
                            or frame["name"] not in visible or not isinstance(frame["call_id"], str)
                            or not re.fullmatch(r"agentloop-mcp-(?:[0-9a-f]{64}|[1-8]-[1-9][0-9]?)", frame["call_id"])):
                        raise Rejected("MCP_TOOL_DENIED")
                    await checkout(http, hub, credential, claim)
                    name = frame["name"]
                    invocation = ToolInvocationRequest(
                        execution_ref=request.execution_ref, actor=request.actor, skill_binding=None,
                        tool_name=name, capability_id=name, requested_name=name, parameters=frame["parameters"],
                        idempotency_key=frame["call_id"], artifact_scope_ref=request.artifact_scope_ref,
                    )
                    result = await execute_while_connected(reader, gateway, invocation)
                    visible = snapshot()
                    value = result.value or {}
                    # Native IDs, outcome and receipt acknowledgement come directly from the executor.
                    public = {k: value[k] for k in ("invocation_id", "outcome", "receipt_status", "side_effect_state",
                                                    "mcp_result", "tool_names") if k in value}
                    code = getattr(result.error, "code", None) or value.get("error_code")
                    await send(writer, {"status": result.status, "value": public, "tools": tools(visible), "code": code})
    except Rejected as error:
        with suppress(ConnectionError):
            await send(writer, {"status": "rejected", "code": str(error), "tools": []})
    except (BrokenPipeError, ConnectionResetError):
        pass
    except Exception as error:
        # Native exceptions may contain service headers and user data. Log only their type.
        print(f"AgentLoop MCP adapter failure: {type(error).__name__}", flush=True)
        with suppress(ConnectionError):
            await send(writer, {"status": "rejected", "code": "MCP_ADAPTER_UNAVAILABLE", "tools": []})
    finally:
        writer.close()
        with suppress(ConnectionError):
            await writer.wait_closed()


async def main():
    import httpx

    credential = required_secret("AGENTLOOP_MCP_RUNTIME_CREDENTIAL")
    os.environ["XAGENTS_XG_SERVICE_TOKEN"] = required_secret("AGENTLOOP_MCP_OPS_SERVICE_TOKEN")
    os.environ["GATEWAY_SERVICE_TOKEN"] = required_secret("AGENTLOOP_MCP_GATEWAY_SERVICE_TOKEN")
    os.environ["XAGENT_CREDENTIAL_ENCRYPTION_KEY"] = required_secret("AGENTLOOP_MCP_CREDENTIAL_KEY")
    from xagent.runtime.mcp_runtime import McpRuntimeResources, McpRuntimeSettings

    path = Path(os.environ["AGENTLOOP_MCP_SOCKET"])
    path.unlink(missing_ok=True)
    os.umask(0o077)
    hub = os.environ["XAGENTS_HUB_BASE_URL"].rstrip("/")
    async with McpRuntimeResources(McpRuntimeSettings.from_env()) as resources:
        async with httpx.AsyncClient(timeout=12, follow_redirects=False, trust_env=False) as http:
            server = await asyncio.start_unix_server(
                lambda reader, writer: handle(reader, writer, resources, http, hub, credential),
                path, limit=FRAME_LIMIT,
            )
            os.chown(path, 0, 1000)
            path.chmod(0o660)
            async with server:
                await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
