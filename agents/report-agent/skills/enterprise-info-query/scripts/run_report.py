"""Run the enterprise-info Skill through report-agent's workspace contract."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

from mcp_client import get_mcp_client, configure_result_client
from query_enterprise import run as run_query

MODES = {"search", "detail", "credit", "equity-graph", "investments", "financial", "annual-report", "balance-sheet"}


def _workspace_path(value: str, workspace: Path, *, suffixes: set[str]) -> Path:
    raw = Path(value)
    path = (workspace / raw if not raw.is_absolute() else raw).resolve()
    if not path.is_relative_to(workspace) or path == workspace or any(part.startswith(".") for part in path.relative_to(workspace).parts):
        raise ValueError("输出路径必须位于当前工作区且不能使用隐藏目录")
    if path.suffix.lower() not in suffixes:
        raise ValueError(f"输出文件格式必须是 {', '.join(sorted(suffixes))}")
    if path.exists():
        raise ValueError("输出文件已存在，请使用新路径")
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _request(value: str) -> dict:
    try:
        request = json.loads(value)
    except json.JSONDecodeError as exc:
        raise ValueError("request-json 必须是 JSON 对象") from exc
    if not isinstance(request, dict) or set(request) - {"enterpriseName", "busiName", "mode", "matchType", "region", "offset"}:
        raise ValueError("请求字段无效")
    name = request.get("enterpriseName", request.get("busiName"))
    mode = request.get("mode")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("必须提供 enterpriseName")
    if mode not in MODES:
        raise ValueError("mode 必须是 search、detail、credit、equity-graph、investments、financial、annual-report 或 balance-sheet")
    if mode != "search" and any(char in name for char in ("*", "%", "?")):
        raise ValueError("除 search 外必须提供完整企业名称")
    offset = request.get("offset", 0)
    if type(offset) is not int or offset < 0:
        raise ValueError("offset 必须是非负整数")
    return {"enterpriseName": name.strip(), "mode": mode, "matchType": str(request.get("matchType") or ""), "region": str(request.get("region") or ""), "offset": offset}


def _args(request: dict) -> SimpleNamespace:
    return SimpleNamespace(
        mode=request["mode"], busi_name=request["enterpriseName"], match_type=request["matchType"],
        region=request["region"], offset=request["offset"], graph_output=None, output=None,
    )


def execute(skill_root: Path, request: dict, output: str, json_output: str | None = None) -> dict:
    workspace_root = os.environ.get("AGENTLOOP_WORKSPACE_ROOT")
    if not workspace_root:
        raise ValueError("AGENTLOOP_WORKSPACE_ROOT 未配置")
    workspace = Path(workspace_root).resolve()
    if not workspace.exists():
        raise ValueError("AGENTLOOP_WORKSPACE_ROOT 不存在")
    request = _request(json.dumps(request, ensure_ascii=False) if isinstance(request, dict) else request)
    html_path = None
    if request["mode"] == "search":
        result_path = _workspace_path(output, workspace, suffixes={".json"})
        json_path = result_path
    else:
        html_path = _workspace_path(output, workspace, suffixes={".html", ".htm"})
        json_path = _workspace_path(json_output or str(html_path.with_suffix(".json")), workspace, suffixes={".json"})
    operation = workspace / "enterprise-info-work" / uuid.uuid4().hex
    operation.mkdir(parents=True, exist_ok=False)
    os.environ["SKILL_PACKAGE_DIR"] = str(skill_root)
    os.environ["OUTPUT_DIR"] = str(operation)
    os.environ["TEMP_DIR"] = str(operation / "temp")
    Path(os.environ["TEMP_DIR"]).mkdir()
    try:
        result = run_query(_args(request))
        if html_path is not None:
            source_key = "html_report_output" if "html_report_output" in result else "equity_graph_output"
            source = Path(result.get(source_key, ""))
            if not source.is_file() or not source.resolve().is_relative_to(operation):
                raise RuntimeError("企业报告 HTML 未在本次工作区生成")
            shutil.copyfile(source, html_path)
            result[source_key] = str(html_path)
        json_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        client = get_mcp_client()
        errors = result.get("source_errors") if isinstance(result, dict) else None
        status = "partial" if errors else "success"
        caveats = []
        if isinstance(result, dict):
            caveats.extend(result.get("credit_caveats") or [])
            caveats.extend(result.get("caveats") or [])
        artifacts = []
        for path in [json_path, *([html_path] if html_path is not None else [])]:
            assert path is not None
            artifacts.append({"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "bytes": path.stat().st_size, "kind": "json" if path.suffix == ".json" else "html"})
        return {
            "schema": "report-agent.enterprise-info-delivery/v1", "status": status,
            "skill": "enterprise-info-query", "request": request,
            "dataMode": client.data_mode or "unknown", "transport": client.mode,
            "result": result, "artifacts": artifacts, "mcpCalls": list(client.calls),
            "evidenceReceipt": {"schema": "agentloop.toolEvidenceReceipt/v1", "evidenceKinds": {
                "satisfied": ["source_summary", "record_counts"] if status == "success" else [],
                "caveated": ["explicit_caveats"] if caveats else (["partial_source"] if status == "partial" else []),
                "failed": ["source_summary"] if status == "partial" else [],
            }, "caveats": caveats or (["部分财务来源失败，HTML 仅保留已返回内容。"] if status == "partial" else [])},
        }
    finally:
        os.environ.pop("OUTPUT_DIR", None)
        os.environ.pop("TEMP_DIR", None)
        os.environ.pop("SKILL_PACKAGE_DIR", None)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["query", "prepare-inputs"])
    parser.add_argument("--request-json", required=True)
    parser.add_argument("--output")
    parser.add_argument("--input-file", nargs="?")
    parser.add_argument("--json-output")
    args = parser.parse_args()
    try:
        if args.action == "prepare-inputs":
            from report_agent_runtime.source_inputs import prepare_inputs
            result = prepare_inputs(Path(__file__).resolve().parents[1], json.loads(args.request_json), args.input_file)
        else:
            if not args.output:
                raise ValueError("query 需要 output")
            configure_result_client(args.input_file)
            result = execute(Path(__file__).resolve().parents[1], json.loads(args.request_json), args.output, args.json_output)
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result["status"] in ("success", "ready", "calls_required", "ready_with_source_failures") else 2
    except Exception as exc:
        failure = {"schema": "report-agent.enterprise-info-delivery/v1", "status": "failed", "error": str(exc)}
        client = None
        try:
            client = get_mcp_client()
        except Exception:
            pass
        if hasattr(exc, "to_dict"):
            failure["error_detail"] = exc.to_dict()
        if client is not None and client.calls:
            failure["mcpCalls"] = list(client.calls)
        print(json.dumps(failure, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

