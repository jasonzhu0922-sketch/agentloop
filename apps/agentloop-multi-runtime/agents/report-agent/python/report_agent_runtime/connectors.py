"""Connector transport and the versioned full-result HTTP contract."""
import json
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from urllib.parse import urlparse

OPERATIONS = {"report-eplat-connector": {"YFZK_RPT01", "YFZK_RPT02", "JR_RPT01", "JR_RPT02", "JR_RPT03"}, "znsd-connector": {"S_BZ_OC_996", "S_BZ_OC_995"}}
OPERATIONS["enterprise-info"] = {
    "search", "detail", "creditScore", "entCreditRating", "stockReport",
    "investments", "reportListByName", "zCFZBList", "zYCWZBList",
}
OPERATIONS["time_service"] = {"get_current_datetime"}
RESPONSE_SCHEMA = "report-agent.connectorResponse/v1"
PAYLOAD_SCHEMA = "report-agent.connectorPayload/v1"
ENTERPRISE_API_CODES = {
    "search": "advSearchNew",
    "detail": "detailAndContactByName",
    "creditScore": "creditScore",
    "entCreditRating": "entCreditRating",
    "stockReport": "stockReport",
    "investments": "investments",
    "reportListByName": "reportListByName",
    "zCFZBList": "zCFZBList",
    "zYCWZBList": "zYCWZBList",
}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None
class EmptyData(Exception):
    pass


class ConnectorError(Exception):
    """Connector failure with structured evidence for model-side correction."""

    def __init__(self, message, *, category="connector_error", connector_id=None,
                 ctool_id=None, arguments=None, request_id=None,
                 upstream_status=None, upstream_message=None, retryable=False,
                 correction_hint=None):
        super().__init__(message)
        self.category = category
        self.connector_id = connector_id
        self.ctool_id = ctool_id
        self.arguments = arguments
        self.request_id = request_id
        self.upstream_status = upstream_status
        self.upstream_message = upstream_message
        self.retryable = bool(retryable)
        self.correction_hint = correction_hint

    def to_dict(self):
        return {
            "category": self.category,
            "connector": self.connector_id,
            "operation": self.ctool_id,
            "arguments": self.arguments,
            "requestId": self.request_id,
            "upstreamStatus": self.upstream_status,
            "upstreamMessage": self.upstream_message,
            "retryable": self.retryable,
            "correctionHint": self.correction_hint,
            "message": str(self),
        }


def _safe_arguments(arguments):
    """Copy request arguments while excluding credential fields."""
    if not isinstance(arguments, dict):
        return None
    hidden = {"clientId", "clientSecret", "token", "access_token", "authorization"}
    return {key: value for key, value in arguments.items() if key not in hidden}

def _credential_value(name):
    value = os.environ.get(name)
    if value:
        return value
    config_path = os.environ.get("REPORT_AGENT_CONNECTOR_CONFIG")
    if not config_path:
        return None
    path = Path(config_path).resolve().parent.parent / ".env"
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    prefix = name + "="
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or not stripped.startswith(prefix):
            continue
        value = stripped[len(prefix):].strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        return value or None
    return None

def _rows_from_upstream(document):
    """Normalize ePlat and simple JSON connector responses to object rows."""
    if isinstance(document, list):
        return [row for row in document if isinstance(row, dict)]
    if not isinstance(document, dict):
        raise ConnectorError("连接器响应必须为 JSON 对象或数组")
    block = document.get("__blocks__", {}).get("result") if isinstance(document.get("__blocks__"), dict) else None
    if isinstance(block, dict):
        columns = [str(item.get("name") or "") for item in (block.get("meta") or {}).get("columns", []) if isinstance(item, dict)]
        rows = block.get("rows")
        if isinstance(rows, list):
            if all(isinstance(row, dict) for row in rows):
                return rows
            if columns and all(isinstance(row, list) and len(row) == len(columns) for row in rows):
                return [dict(zip(columns, row)) for row in rows]
            raise ConnectorError("ePlat rows 与列定义不一致")
    for key in ("rows", "records", "list", "accounts"):
        rows = document.get(key)
        if isinstance(rows, list) and all(isinstance(row, dict) for row in rows):
            return rows
    result = document.get("result")
    if isinstance(result, list) and all(isinstance(row, dict) for row in result):
        return result
    # znsd attachment APIs may return parallel billno/value arrays.
    if isinstance(result, dict) and isinstance(result.get("billno"), list) and isinstance(result.get("value"), list):
        if len(result["billno"]) != len(result["value"]):
            raise ConnectorError("znsd billno/value 数量不一致")
        return [{"billno": bill, "value": value} for bill, value in zip(result["billno"], result["value"])]
    system = document.get("__sys__")
    if isinstance(system, dict) and system.get("status") in (0, 1):
        # A successful znsd query with no matches may omit __blocks__.result.
        return []
    raise ConnectorError("连接器响应缺少可识别的结果行")

def _upstream_success(document, *, connector_id=None, ctool_id=None,
                      arguments=None):
    if not isinstance(document, dict):
        return True
    system = document.get("__sys__")
    if not isinstance(system, dict):
        return True
    status = system.get("status")
    if status not in (0, 1):
        trace_id = system.get("traceId") or system.get("requestId")
        detail = str(system.get("msg") or "unknown error")[:2000]
        correction_hint = (
            "先核对 operation、companyCode 和期间字段；若参数与成功请求一致仍失败，"
            "应把该 requestId/traceId 交给上游报表平台排查 SQL 和数据版本。"
        )
        if ctool_id in {"JR_RPT01", "JR_RPT02"}:
            correction_hint = (
                "先核对 operation、companyCode 和期间字段；若 companyCode 是从目录的 "
                "SECOND_INNER_CODE_GL/companyInnerCode 映射而来，恢复用户原始报支公司代码后重试；"
                "若仍失败，把该 requestId/traceId 交给上游报表平台排查 SQL 和数据版本。"
            )
        raise ConnectorError(
            f"上游接口执行失败 [{ctool_id or 'unknown'}]：{detail}",
            category="upstream_execution",
            connector_id=connector_id,
            ctool_id=ctool_id,
            arguments=_safe_arguments(arguments),
            request_id=trace_id,
            upstream_status=status,
            upstream_message=detail,
            retryable=False,
            correction_hint=correction_hint,
        )
    return True

def _upstream_count(document, row_count):
    if not isinstance(document, dict):
        return row_count
    block = document.get("__blocks__", {}).get("result") if isinstance(document.get("__blocks__"), dict) else None
    attr = block.get("attr") if isinstance(block, dict) else None
    for value in (attr.get("count") if isinstance(attr, dict) else None, document.get("resultCount"), document.get("maxNum")):
        try:
            if value is None or str(value).strip() == "":
                continue
            return int(value)
        except (TypeError, ValueError):
            continue
    return row_count


def _result_count(result):
    """Count row-style and arbitrary payload-style connector results."""
    if isinstance(result, list):
        return len(result)
    if result in (None, ""):
        return 0
    return 1

class Connector:
    def __init__(self, config=None):
        path = os.environ.get("REPORT_AGENT_CONNECTOR_CONFIG")
        if config is None:
            if not path:
                raise ValueError("必须配置 REPORT_AGENT_CONNECTOR_CONFIG")
            with open(path, encoding="utf-8") as source:
                config = json.load(source)
        self.config = config
        self.mode = config.get("mode")
        if self.mode not in ("mock", "http"):
            raise ValueError("connector mode 必须为 mock 或 http")
        # mock is an explicit in-process fixture used by offline unit tests only.
        self.data_mode = "mock" if self.mode == "mock" else None
        self.calls = []
        self.auth_events = []
        self._lock = threading.Lock()

    def _record_call(self, call):
        with self._lock:
            self.calls.append(call)

    def _finish_success(self, *, connector_id, ctool_id, arguments, result, data_mode, request_id):
        with self._lock:
            if self.data_mode is not None and self.data_mode != data_mode:
                raise ConnectorError(
                    "同一报告不能混合模拟与真实数据源",
                    category="data_mode_mismatch", connector_id=connector_id,
                    ctool_id=ctool_id, arguments=_safe_arguments(arguments),
                    request_id=request_id,
                    correction_hint="统一本次报告的 dataMode 后再重试。",
                )
            self.data_mode = data_mode
            self.calls.append({"connector": connector_id, "operation": ctool_id, "arguments": _safe_arguments(arguments),
                               "transport": self.mode, "dataMode": data_mode, "requestId": request_id,
                               "rowCount": _result_count(result), "complete": True, "status": "success"})
        return result

    def _enterprise_token(self, cfg):
        auth = cfg.get("auth") if isinstance(cfg.get("auth"), dict) else {}
        now = time.monotonic()
        cached = getattr(self, "_enterprise_token_cache", None)
        if cached and cached[1] > now:
            return cached[0]
        token_url = auth.get("tokenUrl")
        client_id = _credential_value(auth.get("clientIdEnv", "REPORT_AGENT_ENTERPRISE_CLIENT_ID"))
        client_secret = _credential_value(auth.get("clientSecretEnv", "REPORT_AGENT_ENTERPRISE_CLIENT_SECRET"))
        if not isinstance(token_url, str) or not token_url:
            raise ConnectorError("enterprise-info 未配置 tokenUrl", category="configuration", connector_id="enterprise-info")
        if not client_id or not client_secret:
            raise ConnectorError("enterprise-info client_id/client_secret 环境变量未配置", category="authentication", connector_id="enterprise-info")
        parsed = urlparse(token_url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ConnectorError("enterprise-info tokenUrl 必须是无凭据的 HTTPS 地址", category="configuration", connector_id="enterprise-info")
        request = urllib.request.Request(
            token_url,
            data=json.dumps({"client_id": client_id, "client_secret": client_secret}, ensure_ascii=False).encode(),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.build_opener(_NoRedirect).open(request, timeout=30) as response:
                document = json.loads(response.read(2_000_001))
        except urllib.error.HTTPError as exc:
            raise ConnectorError("enterprise-info token HTTP 请求失败", category="authentication", connector_id="enterprise-info", upstream_status=exc.code, retryable=exc.code >= 500) from None
        except Exception as exc:
            raise ConnectorError(f"enterprise-info token 请求失败：{type(exc).__name__}", category="authentication", connector_id="enterprise-info", retryable=True) from None
        if not isinstance(document, dict) or document.get("success") is not True or str(document.get("code")) != "0" or not isinstance(document.get("token"), str) or not document["token"]:
            message = str(document.get("message") or "token 响应无效")[:500] if isinstance(document, dict) else "token 响应无效"
            raise ConnectorError(f"enterprise-info token 获取失败：{message}", category="authentication", connector_id="enterprise-info", retryable=False)
        try:
            expires = max(60, int(document.get("expires_in", 7200)) - 60)
        except (TypeError, ValueError):
            expires = 3540
        self._enterprise_token_cache = (document["token"], now + expires)
        self.auth_events.append({"connector": "enterprise-info", "event": "token_acquired", "expiresIn": expires + 60})
        return document["token"]

    def _enterprise_call(self, cfg, ctool_id, arguments):
        url = cfg.get("url")
        parsed = urlparse(url or "")
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ConnectorError("enterprise-info URL 必须是无凭据的 HTTPS 地址", category="configuration", connector_id="enterprise-info", ctool_id=ctool_id)
        auth = cfg.get("auth") if isinstance(cfg.get("auth"), dict) else {}
        token = self._enterprise_token(cfg)
        api_code = (cfg.get("apiCodes") or {}).get(ctool_id, ENTERPRISE_API_CODES.get(ctool_id, ctool_id))
        body = {"client_id": _credential_value(auth.get("clientIdEnv", "REPORT_AGENT_ENTERPRISE_CLIENT_ID")), "token": token, "apiCode": api_code}
        for key, value in arguments.items():
            body["matchType" if key == "match_type" else key] = value
        request = urllib.request.Request(url, data=json.dumps(body, ensure_ascii=False).encode(), headers={"Content-Type": "application/json", "Accept": "application/json"}, method="POST")
        safe_arguments = _safe_arguments(arguments)
        try:
            with urllib.request.build_opener(_NoRedirect).open(request, timeout=30) as response:
                raw = response.read(20_000_001)
                if len(raw) > 20_000_000:
                    raise ConnectorError("enterprise-info 响应超过 20 MB", category="response_too_large", connector_id="enterprise-info", ctool_id=ctool_id, arguments=safe_arguments, correction_hint="按企业名称和明确查询范围拆分请求，不能静默截断结果。")
                document = json.loads(raw)
        except ConnectorError:
            raise
        except urllib.error.HTTPError as exc:
            raise ConnectorError("enterprise-info HTTP 请求失败", category="transport_http", connector_id="enterprise-info", ctool_id=ctool_id, arguments=safe_arguments, upstream_status=exc.code, retryable=exc.code >= 500) from None
        except Exception as exc:
            raise ConnectorError(f"enterprise-info 请求失败：{type(exc).__name__}", category="transport", connector_id="enterprise-info", ctool_id=ctool_id, arguments=safe_arguments, retryable=True) from None
        status = document.get("responseStatus") if isinstance(document, dict) else None
        if isinstance(status, dict) and (status.get("success") is False or str(status.get("errorCode", "0")) not in {"0", "None", ""}):
            message = str(status.get("message") or "上游返回业务错误")[:1000]
            raise ConnectorError(f"enterprise-info 上游业务错误 [{ctool_id}]：{message}", category="upstream_execution", connector_id="enterprise-info", ctool_id=ctool_id, arguments=safe_arguments, request_id=status.get("tran_id"), retryable=False)
        if not isinstance(document, dict):
            raise ConnectorError("enterprise-info 响应必须是 JSON 对象", category="protocol", connector_id="enterprise-info", ctool_id=ctool_id, arguments=safe_arguments)
        request_id = status.get("tran_id") if isinstance(status, dict) else None
        return document, "live", request_id or str(uuid.uuid4())

    def __call__(self, *, connector_id, ctool_id, arguments):
        if ctool_id not in OPERATIONS.get(connector_id, set()):
            raise ValueError("未声明的连接器操作")
        if not isinstance(arguments, dict):
            raise ValueError("arguments 必须为对象")
        if self.mode == "mock":
            from .mock_data import mock_call
            result = mock_call(connector_id, ctool_id, arguments)
            data_mode, request_id = "mock", None
        else:
            cfg = self.config.get("connectors", {}).get(connector_id, {})
            if connector_id == "enterprise-info" and isinstance(cfg.get("auth"), dict) and cfg["auth"].get("type") == "enterprise_token":
                try:
                    result, data_mode, request_id = self._enterprise_call(cfg, ctool_id, arguments)
                except ConnectorError as exc:
                    self._record_call({"connector": connector_id, "operation": ctool_id, "arguments": _safe_arguments(arguments),
                                       "transport": self.mode, "dataMode": "live", "requestId": exc.request_id,
                                       "rowCount": 0, "complete": False, "status": "failed", "error": exc.to_dict()})
                    raise
                return self._finish_success(connector_id=connector_id, ctool_id=ctool_id, arguments=arguments, result=result, data_mode=data_mode, request_id=request_id)
            endpoints = cfg.get("endpoints")
            url = endpoints.get(ctool_id) if isinstance(endpoints, dict) else cfg.get("url", "")
            parsed = urlparse(url)
            if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError("连接器 URL 无效")
            if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
                raise ValueError("非本机连接器必须使用 HTTPS")
            headers = {"Content-Type": "application/json", "Accept": "application/json"}
            body = dict(arguments)
            auth = cfg.get("auth") if isinstance(cfg.get("auth"), dict) else {}
            if auth.get("type") == "client_body_credentials":
                client_id_env = auth.get("clientIdEnv", "REPORT_AGENT_CONNECTOR_CLIENT_ID")
                client_secret_env = auth.get("clientSecretEnv", "REPORT_AGENT_CONNECTOR_CLIENT_SECRET")
                client_id = _credential_value(client_id_env)
                client_secret = _credential_value(client_secret_env)
                if not client_id or not client_secret:
                    raise ConnectorError("连接器 clientId/clientSecret 环境变量未配置")
                body[auth.get("clientIdField", "clientId")] = client_id
                body[auth.get("clientSecretField", "clientSecret")] = client_secret
                if auth.get("pagination"):
                    body.setdefault("showCount", "true")
                    body.setdefault("offset", "0")
                    body.setdefault("limit", str(auth.get("limit", 10000)))
            elif cfg.get("tokenEnv"):
                token = os.environ.get(cfg["tokenEnv"])
                if not token:
                    raise ConnectorError("连接器鉴权环境变量未配置")
                headers["Authorization"] = "Bearer " + token
            payload = body if isinstance(endpoints, dict) else {"connector_id": connector_id, "ctool_id": ctool_id, "arguments": arguments}
            request = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode(), headers=headers, method="POST")
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs): return None
            safe_arguments = _safe_arguments(arguments)
            try:
                with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
                    raw = response.read(20_000_001)
                    if len(raw) > 20_000_000:
                        raise ConnectorError(
                            f"接口响应超过 20 MB [{ctool_id}]",
                            category="response_too_large", connector_id=connector_id,
                            ctool_id=ctool_id, arguments=safe_arguments,
                            correction_hint="按明确业务范围拆分查询，不能静默截断结果。",
                        )
                    document = json.loads(raw)
            except ConnectorError as exc:
                if exc.connector_id is None:
                    exc.connector_id = connector_id
                if exc.ctool_id is None:
                    exc.ctool_id = ctool_id
                if exc.arguments is None:
                    exc.arguments = safe_arguments
                self._record_call({"connector": connector_id, "operation": ctool_id,
                                   "arguments": safe_arguments, "transport": self.mode,
                                   "dataMode": "live", "requestId": exc.request_id,
                                   "rowCount": 0, "complete": False, "status": "failed",
                                   "error": exc.to_dict()})
                raise
            except urllib.error.HTTPError as exc:
                error = ConnectorError(
                    f"连接器 HTTP {exc.code} [{ctool_id}]；未获得业务结果",
                    category="transport_http", connector_id=connector_id,
                    ctool_id=ctool_id, arguments=safe_arguments,
                    upstream_status=exc.code, retryable=exc.code >= 500,
                    correction_hint="检查连接器地址、鉴权和上游服务状态；不要把 HTTP 错误当作空数据。",
                )
                self._record_call({"connector": connector_id, "operation": ctool_id,
                                   "arguments": safe_arguments, "transport": self.mode,
                                   "dataMode": "live", "requestId": None,
                                   "rowCount": 0, "complete": False, "status": "failed",
                                   "error": error.to_dict()})
                raise error from None
            except Exception as exc:
                error = ConnectorError(
                    f"连接器请求失败 [{ctool_id}]：{type(exc).__name__}",
                    category="transport", connector_id=connector_id,
                    ctool_id=ctool_id, arguments=safe_arguments,
                    retryable=True,
                    correction_hint="检查网络、连接器地址和鉴权配置；不要把请求失败当作空数据。",
                )
                self._record_call({"connector": connector_id, "operation": ctool_id,
                                   "arguments": safe_arguments, "transport": self.mode,
                                   "dataMode": "live", "requestId": None,
                                   "rowCount": 0, "complete": False, "status": "failed",
                                   "error": error.to_dict()})
                raise error from None
            if isinstance(endpoints, dict):
                system = document.get("__sys__") if isinstance(document, dict) else None
                request_id = (system.get("traceId") or system.get("requestId")) if isinstance(system, dict) else None
                try:
                    _upstream_success(document, connector_id=connector_id,
                                      ctool_id=ctool_id, arguments=arguments)
                except ConnectorError as exc:
                    self._record_call({"connector": connector_id, "operation": ctool_id,
                                       "arguments": safe_arguments, "transport": self.mode,
                                       "dataMode": "live", "requestId": request_id or exc.request_id,
                                       "rowCount": 0, "complete": False, "status": "failed",
                                       "error": exc.to_dict()})
                    raise
                result = _rows_from_upstream(document)
                total_count = _upstream_count(document, len(result))
                limit = int(auth.get("limit", 10000)) if auth.get("pagination") else None
                if limit is not None and total_count > len(result) and len(result) < limit:
                    raise ConnectorError("上游返回分页子集，不能用未取齐的数据生成报告")
                data_mode = "live"
                request_id = ((document.get("__sys__") or {}).get("traceId") if isinstance(document.get("__sys__"), dict) else None) or str(uuid.uuid4())
            else:
                if not isinstance(document, dict):
                    raise ConnectorError("连接器响应协议无效")
                schema = document.get("schema")
                result, data_mode = None, document.get("dataMode")
                if data_mode not in ("mock", "live"):
                    raise ConnectorError("接口必须声明 dataMode=mock 或 live")
                if document.get("complete") is not True:
                    raise ConnectorError("取数未完成，不能用分页子集生成报告")
                request_id = document.get("requestId")
                if not isinstance(request_id, str) or not 1 <= len(request_id) <= 191:
                    raise ConnectorError("接口必须提供 requestId")
                if schema == RESPONSE_SCHEMA:
                    result = document.get("rows")
                    if not isinstance(result, list) or any(not isinstance(row, dict) for row in result):
                        raise ConnectorError("rows 必须为对象数组")
                    if type(document.get("rowCount")) is not int or document["rowCount"] != len(result):
                        raise ConnectorError("接口记录数与 rows 不一致")
                elif schema == PAYLOAD_SCHEMA and connector_id in {"enterprise-info", "time_service"}:
                    result = document.get("payload")
                    if type(document.get("rowCount")) is not int or document["rowCount"] != _result_count(result):
                        raise ConnectorError("接口记录数与 payload 不一致")
                else:
                    raise ConnectorError("连接器响应协议无效，需要 report-agent.connectorResponse/v1 或 connectorPayload/v1")
        return self._finish_success(connector_id=connector_id, ctool_id=ctool_id, arguments=arguments, result=result, data_mode=data_mode, request_id=request_id)
