"""Consume Runtime-materialized Report Data MCP Results; never open a connection."""
import json
import base64
import hashlib
import os
import threading
from pathlib import Path
import copy



ACCOUNT_GET = "baowu_get_company_accounts"
ACCOUNT_SEARCH = "baowu_search_company_accounts"
ACCOUNT_LIST = "baowu_list_company_accounts"
DIRECTORY_TOOLS = (ACCOUNT_SEARCH, ACCOUNT_GET, ACCOUNT_LIST)


class EmptyData(Exception):
    pass


class ReportDataError(Exception):
    """MCP call failure with a bounded correction hint."""
    def __init__(self, message, *, category="mcp_error", source=None, operation=None, arguments=None,
                 request_id=None, upstream_status=None, upstream_message=None, retryable=False, correction_hint=None, required_calls=None, source_result_ref=None):
        super().__init__(message)
        self.category, self.source, self.operation = category, source, operation
        self.arguments, self.request_id = arguments, request_id
        self.upstream_status, self.upstream_message = upstream_status, upstream_message
        self.retryable, self.correction_hint = bool(retryable), correction_hint
        self.required_calls = required_calls or []
        self.source_result_ref = source_result_ref

    def to_dict(self):
        return {"category": self.category, "source": self.source, "operation": self.operation,
                "arguments": _safe_arguments(self.arguments), "requestId": self.request_id,
                "upstreamStatus": self.upstream_status, "upstreamMessage": self.upstream_message,
                "retryable": self.retryable, "correctionHint": self.correction_hint, "message": str(self), "requiredCalls": self.required_calls, "sourceResultRef": self.source_result_ref}


def _safe_arguments(arguments):
    hidden = {"clientid", "clientsecret", "client_id", "client_secret", "token", "access_token", "authorization", "selectiontoken"}
    if isinstance(arguments, list):
        return [_safe_arguments(value) for value in arguments]
    if isinstance(arguments, dict):
        return {key: _safe_arguments(value) for key, value in arguments.items() if key.lower() not in hidden}
    return arguments


def _result_count(result):
    if isinstance(result, list):
        return len(result)
    return 0 if result in (None, "") else 1


def call_spec(source, operation, arguments):
    return {"tool": "report_data_call", "arguments": {"source": source, "operation": operation, "arguments": arguments}}


def workspace_input(path):
    path = str(path)
    if path.startswith("@workspace/"):
        path = str(Path(os.environ["AGENTLOOP_WORKSPACE_ROOT"]) / path[len("@workspace/"):])
    return Path(path)


class ReportDataClient:
    def __init__(self, config=None, *, input_file=None):
        if config is None and os.environ.get("REPORT_AGENT_MOCK_CONFIG"):
            try:
                with open(os.environ["REPORT_AGENT_MOCK_CONFIG"], encoding="utf-8") as handle:
                    config = json.load(handle)
            except (OSError, json.JSONDecodeError):
                raise ValueError("Report Agent test fixture configuration is unavailable") from None
        self.config = config or {"mode": "mcp"}
        self.mode = self.config.get("mode", "mcp")
        if self.mode not in ("mcp", "mock"):
            raise ValueError("直连上游 API 已迁移；仅支持平台 Report Data MCP 或显式测试 mock")
        self.data_mode = "mock" if self.mode == "mock" else None
        self.calls = []
        self._lock = threading.Lock()
        self._records = []
        self._loaded_files = set()
        if input_file:
            if self.mode == "mock":
                raise ReportDataError("不能将正式 MCP Results 与 mock 模式混合", category="data_mode_mismatch")
            self._load_results(input_file)

    def _finish(self, source, operation, arguments, result, data_mode, request_id, source_ref=None, read_refs=None):
        with self._lock:
            if self.data_mode is not None and self.data_mode != data_mode:
                raise ReportDataError("同一报告不能混合模拟与真实数据源", category="data_mode_mismatch", source=source, operation=operation)
            self.data_mode = data_mode
            rows = result if isinstance(result, list) else result.get("rows") if isinstance(result, dict) else None
            self.calls.append({"source": source, "operation": operation, "arguments": _safe_arguments(arguments),
                               "transport": self.mode, "dataMode": data_mode, "requestId": request_id,
                               "sourceResultRef": source_ref, "sourceResultRefs": ([source_ref] if source_ref else []) + (read_refs or []), "rowCount": len(rows) if isinstance(rows, list) else None, "payloadCount": _result_count(result), "complete": True, "status": "success"})
        return result

    def __call__(self, *, source, operation, arguments):
        if not isinstance(source, str) or not source or not isinstance(operation, str) or not operation:
            raise ValueError("Report Data MCP source 与 operation 必须为非空字符串")
        if not isinstance(arguments, dict):
            raise ValueError("arguments 必须为对象")
        if self.mode == "mock":
            from .mock_data import mock_call
            result = mock_call(source, operation, arguments)
            return self._finish(source, operation, arguments, result, "mock", None)
        try:
            result = self._mcp_call(source, operation, arguments)
        except ReportDataError as error:
            with self._lock:
                self.calls.append({"source": source, "operation": operation, "arguments": _safe_arguments(arguments), "transport": "mcp", "dataMode": "live", "complete": False, "status": "failed", "error": error.to_dict(), "sourceResultRefs": [error.source_result_ref] if error.source_result_ref else []})
            raise
        payload = result.get("payload")
        if not isinstance(payload, (dict, list)):
            raise ReportDataError("Report Data MCP 响应缺少完整 payload", category="protocol", source=source, operation=operation)
        if source == "finance-reports" and operation in {"JR_RPT01", "JR_RPT02", "YFZK_RPT01"}:
            rows = payload if isinstance(payload, list) else payload.get("rows")
            count = result.get("rowCount")
            if not isinstance(rows, list) or (count is not None and (type(count) is not int or count != len(rows))):
                raise ReportDataError("财务明细必须提供完整行数据且与回执记录数一致", category="protocol", source=source, operation=operation)
        if source == "hr-report" and isinstance(payload, dict):
            payload = {**payload, "sourceRequestId": result["requestId"]}
        return self._finish(source, operation, arguments, payload, "live", result.get("requestId"), result.get("_runtimeSourceResultRef"), result.get("_runtimeReadResultRefs"))

    def _mcp_call(self, source, operation, arguments):
        value = self._invoke_tool("report_data_call", {"source": source, "operation": operation, "arguments": arguments}, source, operation)
        if value.get("schema") != "baowu.reportDataResult/v1" or value.get("complete") is not True or value.get("source") != source or value.get("operation") != operation or value.get("dataMode") != "live" or not isinstance(value.get("requestId"), str):
            raise ReportDataError("Report Data MCP returned an incomplete or mismatched result", category="protocol", source=source, operation=operation)
        if value.get("provision") == "read_required":
            ref = value.get("payloadRef")
            if not isinstance(ref, dict) or ref.get("readTool") != "report_data_read" or ref.get("encoding") != "json-utf8" or type(ref.get("byteLength")) is not int or not 0 < ref["byteLength"] <= 64 * 1024 * 1024 or not isinstance(ref.get("resultId"), str) or not isinstance(ref.get("sha256"), str) or len(ref["sha256"]) != 64:
                raise ReportDataError("Report Data MCP payloadRef is invalid", category="protocol", source=source, operation=operation)
            output = bytearray()
            value["_runtimeReadResultRefs"] = []
            while len(output) < ref["byteLength"]:
                chunk = self._invoke_tool("report_data_read", {"resultId": ref["resultId"], "offset": len(output), "length": min(32768, ref["byteLength"] - len(output))}, source, operation, server_key=value.get("_runtimeServer"))
                if chunk.get("schema") != "baowu.reportDataChunk/v1" or chunk.get("encoding") != "base64" or chunk.get("resultId") != ref["resultId"] or chunk.get("offset") != len(output) or chunk.get("sha256") != ref["sha256"] or chunk.get("totalBytes") != ref["byteLength"]:
                    raise ReportDataError("Report Data MCP read-back identity or range mismatch", category="protocol", source=source, operation=operation)
                try:
                    data = base64.b64decode(chunk["data"], validate=True)
                except (ValueError, KeyError):
                    raise ReportDataError("Report Data MCP chunk is invalid", category="protocol", source=source, operation=operation) from None
                if not data or len(data) > 32768 or len(data) != chunk.get("byteLength") or len(output) + len(data) > ref["byteLength"]:
                    raise ReportDataError("Report Data MCP read-back length mismatch", category="protocol", source=source, operation=operation)
                output.extend(data)
                value["_runtimeReadResultRefs"].append(chunk["_runtimeSourceResultRef"])
            if hashlib.sha256(output).hexdigest() != ref["sha256"]:
                raise ReportDataError("Report Data MCP acquired result SHA-256 mismatch", category="protocol", source=source, operation=operation)
            value["payload"] = json.loads(output)
        return value

    def _load_results(self, input_file):
        path = workspace_input(input_file)
        if path.is_dir():
            raise ReportDataError("input-file 必须是正式 bundle 文件；多文件先 materialize 各物化回执为索引 bundle", category="protocol")
        pending = [(path, None, 0)]
        while pending:
            item, expected_hash, depth = pending.pop(0)
            if depth > 64:
                raise ReportDataError("Result bundle 索引深度超出容量，不能认定来源完整", category="capacity")
            try:
                content = item.read_bytes()
            except OSError:
                raise ReportDataError("无法读取 Runtime Result bundle", category="protocol") from None
            actual_hash = hashlib.sha256(content).hexdigest()
            if depth == 0:
                self.input_sha256 = actual_hash
            if expected_hash is not None and actual_hash != expected_hash:
                raise ReportDataError("Runtime 物化来源文件版本改变", category="source_conflict")
            identity = (str(item.resolve()), actual_hash)
            if identity in self._loaded_files:
                continue
            self._loaded_files.add(identity)
            try:
                bundle = json.loads(content)
            except (OSError, ValueError):
                raise ReportDataError("无法读取 Runtime Result bundle", category="protocol") from None
            if not isinstance(bundle, dict) or bundle.get("schema") != "agentloop.runtimeResultEvidenceBundle/v1" or not isinstance(bundle.get("sources"), list):
                raise ReportDataError("输入必须由 materialize_result_json 生成，禁止手工拼装来源数据", category="protocol")
            for entry in bundle["sources"]:
                if not isinstance(entry, dict):
                    raise ReportDataError("Runtime Result source 无效", category="protocol")
                value = entry.get("value")
                if isinstance(value, dict) and value.get("schema") == "agentloop.runtimeResultMaterialization/v2":
                    if entry.get("source", {}).get("toolName") != "materialize_result_json" or not entry.get("sourceResultRef", {}).get("resultId"):
                        raise ReportDataError("来源索引不是 Runtime 物化回执", category="protocol")
                    artifact = value.get("artifact", {})
                    relative, digest = artifact.get("path"), artifact.get("sha256")
                    workspace = Path(os.environ.get("AGENTLOOP_WORKSPACE_ROOT", item.parent)).resolve()
                    if not isinstance(relative, str) or Path(relative).is_absolute() or not isinstance(digest, str) or len(digest) != 64:
                        raise ReportDataError("Runtime 物化索引缺少精确文件身份", category="protocol")
                    nested = (workspace / relative).resolve()
                    if not nested.is_relative_to(workspace):
                        raise ReportDataError("Runtime 物化索引越过工作区", category="protocol")
                    pending.append((nested, digest, depth + 1))
                    continue
                if not isinstance(value, dict) or value.get("schema") != "agentloop.mcpToolResult/v1" or value.get("toolName") not in ("report_data_call", "report_data_read", *DIRECTORY_TOOLS):
                    continue
                if not isinstance(entry.get("sourceResultRef"), dict) or not entry["sourceResultRef"].get("resultId") or not entry.get("source", {}).get("sha256"):
                    raise ReportDataError("MCP Result 缺少来源身份或哈希", category="protocol")
                if not isinstance(value.get("serverKey"), str) or not value["serverKey"] or not entry["source"].get("toolName", "").startswith("mcp_") or not entry["source"]["toolName"].endswith("_" + value["toolName"]):
                    raise ReportDataError("MCP Result producer identity 不匹配", category="protocol")
                raw = value.get("raw")
                if not isinstance(raw, dict) or not isinstance(raw.get("structuredContent"), dict):
                    raise ReportDataError("MCP Result 缺少结构化来源", category="protocol")
                data = raw["structuredContent"]
                failed = value.get("isError") is True or raw.get("isError") is True
                if failed and value["toolName"] in DIRECTORY_TOOLS:
                    error = data.get("error", {})
                    raise ReportDataError(str(error.get("message", "账套主数据查询失败"))[:1000],
                                          category=error.get("code", "upstream_execution"), request_id=error.get("requestId"),
                                          source_result_ref=entry["sourceResultRef"])
                if failed:
                    # A failure may participate in a partial report only when
                    # the validated request is part of that same MCP Result.
                    if not (value["toolName"] == "report_data_call" and data.get("schema") == "baowu.reportDataError/v1"
                            and all(isinstance(data.get(key), str) and data[key] for key in ("source", "operation", "code"))
                            and isinstance(data.get("arguments"), dict)):
                        raise ReportDataError(str(data.get("message", "MCP 来源失败"))[:1000], category=data.get("code", "upstream_execution"),
                                              request_id=data.get("requestId"), upstream_message=data.get("upstreamMessage"),
                                              source_result_ref=entry["sourceResultRef"], correction_hint="缺少可核对的请求范围，保留来源失败并停止，不自动重试。")
                elif value["toolName"] == "report_data_call":
                    if data.get("schema") != "baowu.reportDataResult/v1" or not isinstance(data.get("arguments"), dict):
                        raise ReportDataError("MCP Result 缺少正式请求范围", category="protocol")
                self._records.append(entry)

    def directory_entries(self, period):
        for entry in self._records:
            value = entry["value"]
            tool = value["toolName"]
            if tool not in DIRECTORY_TOOLS:
                continue
            data = value["raw"]["structuredContent"]
            source = data.get("source", {})
            rows = data.get("matches")
            count = data.get("matchCount")
            offset = data.get("offset")
            if (data.get("schema") != "baowu.mainData.companyAccounts/v2" or data.get("operation") != tool
                    or not isinstance(source, dict) or source.get("operation") != "YFZK_RPT02"
                    or source.get("connectorId") != "report-eplat-connector" or source.get("dataMode") != "live"
                    or not source.get("version") or source.get("period") != data.get("period")
                    or source.get("companyFlag") != "集团外" or source.get("expireMonthNum") != "1"
                    or not isinstance(rows, list) or len(rows) != data.get("returnedCount")
                    or type(count) is not int or type(offset) is not int or offset < 0 or offset + len(rows) > count
                    or type(source.get("directoryRowCount")) is not int or count > source["directoryRowCount"]
                    or data.get("truncated") is not (count != len(rows))
                    or any(not isinstance(row, dict) or not row.get("accountCode") or not row.get("companyName") for row in rows)):
                raise ReportDataError("账套来源、版本或返回范围无效", category="protocol")
            if tool == ACCOUNT_GET:
                codes, missing = data.get("codes"), data.get("missingCodes")
                returned = [row["accountCode"] for row in rows]
                if (not isinstance(codes, list) or not codes or not isinstance(missing, list)
                        or len(set(codes)) != len(codes) or sorted(returned + missing) != sorted(codes)
                        or data["truncated"] or offset != 0):
                    raise ReportDataError("精确账套结果与请求范围不符", category="protocol")
            if data["period"] == period:
                yield entry, data

    def account_row(self, period, code, *, prepare=False):
        if self.mode == "mock":
            return self(source="company-directory", operation=ACCOUNT_GET, arguments={"codes": [code], "period": period})[0]
        selected = None
        for entry, data in self.directory_entries(period):
            exact = data["operation"] == ACCOUNT_GET
            if exact and code in data.get("missingCodes", []):
                raise ReportDataError("本期主数据未找到指定账套 " + code, category="account_not_found", source_result_ref=entry["sourceResultRef"])
            for row in data["matches"]:
                if row["accountCode"] != code:
                    continue
                if not row.get("currency"):
                    if exact:
                        raise ReportDataError("账套缺少本位币", category="protocol")
                    continue
                identity = (entry["value"]["serverKey"], data["source"]["version"], row["companyName"], row["currency"])
                if selected and identity != selected[0]:
                    raise ReportDataError("账套来源或版本冲突，请选择一个正式来源", category="source_conflict")
                selected = (identity, entry, data, row)
        if not selected:
            if prepare:
                return None
            raise ReportDataError("缺少指定期间和代码的正式账套资料", category="missing_source_result")
        _, entry, data, row = selected
        result = {"COMPANY_CODE": code, "COMPANY_CODE_CN": row["companyName"],
                  "COMPANY_ACCOUNT": row["currency"], "SHARE_CENTER_BRANCH_CN": row.get("shareCenter", "")}
        if not prepare:
            self._finish("company-directory", data["operation"], {"period": period, "selectedCode": code},
                         [result], "live", data["source"].get("requestId"), entry["sourceResultRef"])
        return result

    def region_rows(self, period, region):
        pages = [(entry, data) for entry, data in self.directory_entries(period)
                 if data["operation"] == ACCOUNT_LIST and data.get("region") == region]
        if len({(e["value"]["serverKey"], d["source"]["version"], d["matchCount"]) for e, d in pages}) != 1:
            raise ReportDataError("请提供同一版本的地区账套清单", category="source_conflict")
        codes = []
        for _, data in sorted(pages, key=lambda pair: pair[1]["offset"]):
            if data["offset"] != len(codes) or any(row.get("shareCenter") != region for row in data["matches"]):
                raise ReportDataError("账套清单分页或地区不一致", category="protocol")
            codes.extend(row["accountCode"] for row in data["matches"])
        if len(codes) != pages[0][1]["matchCount"] or len(codes) != len(set(codes)):
            raise ReportDataError("账套清单不完整或代码重复", category="protocol")
        return [self.account_row(period, code) for code in codes]

    def has(self, spec):
        args = spec["arguments"]
        return bool(self._matches(spec["tool"], args))

    def _matches(self, name, arguments):
        matches = []
        for entry in self._records:
            value = entry["value"]
            if value.get("toolName") != name:
                continue
            raw = value.get("raw")
            data = raw.get("structuredContent") if isinstance(raw, dict) else None
            if not isinstance(data, dict):
                raise ReportDataError("MCP Result 缺少结构化内容", category="protocol")
            if name == "report_data_call":
                matched = (data.get("source") == arguments["source"] and data.get("operation") == arguments["operation"]
                           and json.dumps(_safe_arguments(data.get("arguments")), sort_keys=True) == json.dumps(_safe_arguments(arguments["arguments"]), sort_keys=True))
            else:
                matched = data.get("resultId") == arguments["resultId"] and data.get("offset") == arguments["offset"]
            if matched:
                matches.append(entry)
        return matches

    def _invoke_tool(self, name, arguments, source, operation, server_key=None):
        matches = self._matches(name.removeprefix("mcp_report_data_"), arguments)
        if server_key is not None:
            matches = [entry for entry in matches if entry["value"].get("serverKey") == server_key]
        if not matches:
            raise ReportDataError("缺少与本次请求一致的完整 MCP Result", category="read_required" if name.endswith("report_data_read") else "missing_source_result",
                                  source=source, operation=operation, arguments=arguments,
                                  required_calls=[{"tool": name.removeprefix("mcp_report_data_"), "arguments": arguments}],
                                  correction_hint="通过 Runtime 已注册 MCP 工具调用，再以 materialize_result_json 保存正式 Results；脚本不连接 MCP。")
        first = matches[0]
        if any(entry["value"] != first["value"] for entry in matches[1:]):
            raise ReportDataError("同一请求存在冲突 MCP Results；请显式选择来源", category="source_conflict")
        value = first["value"]
        raw = value["raw"]
        data = raw["structuredContent"]
        if value.get("isError") is True or raw.get("isError") is True:
            raise ReportDataError(str(data.get("message", "MCP 来源失败"))[:1000], category=data.get("code", "upstream_execution"), source=source, operation=operation,
                                  arguments=arguments.get("arguments", arguments), request_id=data.get("requestId"), upstream_status=data.get("upstreamStatus"),
                                  upstream_message=data.get("upstreamMessage"), retryable=data.get("retryable", False), correction_hint=data.get("correctionHint"), source_result_ref=first["sourceResultRef"])
        result = copy.deepcopy(data)
        result["_runtimeSourceResultRef"] = first["sourceResultRef"]
        result["_runtimeServer"] = value.get("serverKey")
        return result
