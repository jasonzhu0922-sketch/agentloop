import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agents/report-agent/python"))
from report_agent_runtime.mcp_client import ReportDataClient, ReportDataError, call_spec
from report_agent_runtime.source_inputs import pending_inputs


def entry(data, tool="report_data_call", index=0, server="selected-report"):
    value = {"schema": "agentloop.mcpToolResult/v1", "serverKey": server, "toolName": tool,
             "isError": False, "raw": {"isError": False, "structuredContent": data}}
    return {"sourceResultRef": {"schema": "agentloop.resultRef/v1", "resultId": "rr_fixture_%s" % index},
            "source": {"kind": "tool", "toolName": "mcp_%s_%s" % (server.replace("-", "_"), tool),
                       "sha256": hashlib.sha256(json.dumps(value).encode()).hexdigest()}, "value": value}


def document(payload, arguments=None, **extra):
    return {"schema": "baowu.reportDataResult/v1", "source": "finance-reports", "operation": "YFZK_RPT01",
            "arguments": arguments if arguments is not None else {"params": {}}, "complete": True, "dataMode": "live",
            "requestId": "upstream-1", "payload": payload, **extra}


def bundle(path, entries):
    Path(path).write_text(json.dumps({"schema": "agentloop.runtimeResultEvidenceBundle/v1", "sources": entries}), encoding="utf-8")


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "sources.json"

    def client(self, entries):
        bundle(self.path, entries)
        return ReportDataClient(input_file=self.path)

    def test_prepay_empty_requires_complete_in_scope_sources_and_preserves_output_kind(self):
        from report_agent_runtime.mcp_client import ACCOUNT_SEARCH
        skill = Path(__file__).resolve().parents[1] / "agents/report-agent/skills/prepay-overdue-report"
        env = dict(os.environ, AGENTLOOP_WORKSPACE_ROOT=self.temp.name,
                   PYTHONPATH=str(skill.parents[1] / "python"), PYTHONDONTWRITEBYTECODE="1")
        account = entry({
            "schema": "baowu.mainData.companyAccounts/v2", "period": "202609", "operation": ACCOUNT_SEARCH,
            "source": {"connectorId": "report-eplat-connector", "operation": "YFZK_RPT02", "period": "202609",
                       "companyFlag": "集团外", "expireMonthNum": "1", "version": "v1", "directoryRowCount": 1, "dataMode": "live"},
            "matches": [{"accountCode": "0001", "companyName": "测试公司", "currency": "CNY"}],
            "matchCount": 1, "returnedCount": 1, "offset": 0, "truncated": False,
        }, ACCOUNT_SEARCH)
        args = {"params": {"companyFlag": "集团外", "companyCode": ["0001"], "expireMonthNum": 1,
                           "updateTime": "202609", "busiType": []}}
        detail = entry(document([], args, rowCount=0), index=1)

        def invoke(action, kind="report", output="report.docx", code=0):
            request = {"companies": ["0001"], "periodStart": "202609", "periodEnd": "202609", "kind": kind}
            result = subprocess.run([sys.executable, str(skill / "scripts/run_report.py"), action,
                "--request-json", json.dumps(request), "--input-file", str(self.path), "--output", output],
                cwd=self.temp.name, env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, code, result.stdout + result.stderr)
            return json.loads(result.stdout)

        for sources in ([detail], [account], [account, entry(document([], args, complete=False), index=1)],
                        [account, entry(document([], args, rowCount=1), index=1)]):
            with self.subTest(sources=sources):
                bundle(self.path, sources)
                receipt = invoke("generate", code=2)
                self.assertEqual(receipt["status"], "failed")
                self.assertEqual(receipt["artifacts"], [])
                self.assertFalse((self.path.parent / "report.docx").exists())

        bundle(self.path, [account, detail])
        self.assertEqual(invoke("prepare-inputs")["status"], "empty")
        summary = invoke("generate", "insights", "summary.json")
        self.assertEqual(summary["status"], "empty")
        self.assertEqual(json.loads((self.path.parent / "summary.json").read_text())["status"], "empty")
        self.assertFalse(list(self.path.parent.rglob("*.docx")))
        receipt = invoke("generate")
        self.assertEqual(receipt["status"], "empty")
        self.assertEqual([call["rowCount"] for call in receipt["mcpCalls"]], [1, 0])
        self.assertEqual(receipt["evidenceReceipt"]["evidenceKinds"]["failed"], [])
        self.assertNotIn("error", receipt["results"][0])
        self.assertEqual(receipt["artifacts"], [])
        self.assertFalse(list(self.path.parent.rglob("*.docx")))

    def test_empty_settlement_requires_two_complete_results_and_never_writes_reports(self):
        skill = Path(__file__).resolve().parents[1] / "agents/report-agent/skills/banned-supplier-report"
        request = {"companies": ["2434"], "periodStart": "202610", "periodEnd": "202610", "kind": "report"}
        args = {"params": {"companyCode": "2434", "yMonStart": "202610", "yMonEnd": "202610"}}
        primary = entry(document([], args, operation="JR_RPT01"))
        for other, expected in [(document([], args, operation="JR_RPT02"), "empty"),
                                (document([], args, operation="JR_RPT02", complete=False), "failed"),
                                (document([{"BILL_NO": "1"}], args, operation="JR_RPT02"), "failed"),
                                (None, "failed")]:
            with self.subTest(other=other):
                bundle(self.path, [primary] + ([entry(other, index=1)] if other else []))
                env = dict(os.environ, AGENTLOOP_WORKSPACE_ROOT=self.temp.name,
                           PYTHONPATH=str(skill.parents[1] / "python"), PYTHONDONTWRITEBYTECODE="1")
                result = subprocess.run([sys.executable, str(skill / "scripts/run_report.py"), "generate",
                    "--request-json", json.dumps(request), "--input-file", str(self.path), "--output", "report.docx"],
                    cwd=self.temp.name, env=env, capture_output=True, text=True)
                receipt = json.loads(result.stdout)
                self.assertEqual(receipt["status"], expected, receipt)
                self.assertEqual(result.returncode, 0 if expected == "empty" else 2)
                self.assertEqual(receipt["artifacts"], [])
                self.assertFalse(list(Path(self.temp.name).rglob("*.docx")))
                if expected == "empty":
                    self.assertEqual(receipt["results"][0]["record_counts"], {"data1": 0, "data2": 0})
                    self.assertNotIn("error", receipt["results"][0])
                    self.assertEqual(len(receipt["mcpCalls"]), 2)
                else:
                    self.assertIn("error", receipt["results"][0])

    def test_directory_exact_reuse_requires_scope_and_separates_counts(self):
        from report_agent_runtime.mcp_client import ACCOUNT_GET, ACCOUNT_SEARCH
        data = {"schema": "baowu.mainData.companyAccounts/v2", "period": "202610", "operation": ACCOUNT_SEARCH,
                "source": {"connectorId": "report-eplat-connector", "operation": "YFZK_RPT02", "period": "202610",
                           "companyFlag": "集团外", "expireMonthNum": "1", "version": "v1", "directoryRowCount": 189, "dataMode": "live"},
                "matches": [{"accountCode": "0001", "companyName": "甲", "currency": "CNY"}],
                "matchCount": 1, "returnedCount": 1, "offset": 0, "truncated": False}
        client = self.client([entry(data, ACCOUNT_SEARCH)])
        self.assertEqual(client.account_row("202610", "0001")["COMPANY_ACCOUNT"], "CNY")
        self.assertEqual(client.calls[0]["sourceResultRef"]["resultId"], "rr_fixture_0")
        self.assertIsNone(client.account_row("202609", "0001", prepare=True))
        self.assertIsNone(client.account_row("202610", "0002", prepare=True))
        other = {**data, "source": {**data["source"], "version": "v2"}}
        with self.assertRaisesRegex(ReportDataError, "版本冲突"):
            self.client([entry(data, ACCOUNT_SEARCH), entry(other, ACCOUNT_SEARCH, 1)]).account_row("202610", "0001")
        empty = {**data, "matches": [], "returnedCount": 0, "matchCount": 0}
        self.assertIsNone(self.client([entry(empty, ACCOUNT_SEARCH)]).account_row("202610", "0001", prepare=True))
        empty.update(operation=ACCOUNT_GET, codes=["0001"], missingCodes=["0001"])
        with self.assertRaisesRegex(ReportDataError, "未找到"):
            self.client([entry(empty, ACCOUNT_GET)]).account_row("202610", "0001", prepare=True)

    def test_export_requires_contiguous_same_version_list_pages(self):
        import runpy
        from report_agent_runtime.mcp_client import ACCOUNT_LIST
        collect = runpy.run_path(str(Path(__file__).resolve().parents[1] /
            "agents/report-agent/skills/company-accounts-export/scripts/export.py"))["collect"]
        request = {"period": "202610"}
        def page(offset, version="A"):
            return entry({"schema": "baowu.mainData.companyAccounts/v2", "period": "202610", "operation": ACCOUNT_LIST,
                "source": {"connectorId": "report-eplat-connector", "operation": "YFZK_RPT02", "period": "202610",
                           "companyFlag": "集团外", "expireMonthNum": "1", "version": version, "directoryRowCount": 2, "dataMode": "live"},
                "matches": [{"accountCode": "000" + str(offset), "companyName": "甲", "currency": "CNY"}],
                "matchCount": 2, "returnedCount": 1, "offset": offset, "truncated": True,
                **({"nextCursor": "next"} if offset == 0 else {})}, ACCOUNT_LIST, offset)
        self.assertEqual(collect(request, self.client([page(0)]))[2], {**request, "cursor": "next"})
        for pages in [[page(1)], [page(0), page(0)], [page(0), page(1, "B")]]:
            with self.assertRaises(ValueError):
                collect(request, self.client(pages))
        rows, refs, pending = collect(request, self.client([page(1), page(0)]))
        self.assertEqual([row["accountCode"] for row in rows], ["0000", "0001"])
        self.assertEqual(len(refs), 2)
        self.assertIsNone(pending)

    def test_native_results_preserve_values_and_source_receipt_without_network(self):
        expected = [{"中文😀": [0, False, None, "", "0"]}]
        client = self.client([entry(document(expected))])
        with patch.object(socket, "create_connection", side_effect=AssertionError("script must not connect")):
            self.assertEqual(client(source="finance-reports", operation="YFZK_RPT01", arguments={"params": {}}), expected)
        self.assertEqual(client.calls[0]["sourceResultRef"]["resultId"], "rr_fixture_0")
        self.assertEqual(client.calls[0]["requestId"], "upstream-1")

    def test_large_result_consumes_only_same_server_chunks_and_verifies_full_hash(self):
        expected = [{"name": "中文😀" * 25000, "zero": 0, "flag": False, "nullable": None}]
        data = json.dumps(expected, ensure_ascii=False).encode()
        digest = hashlib.sha256(data).hexdigest()
        acquired = document(None, provision="read_required", payloadRef={"readTool": "report_data_read", "resultId": "dataset-1", "sha256": digest, "byteLength": len(data), "encoding": "json-utf8"})
        entries = [entry(acquired)]
        for index, offset in enumerate(range(0, len(data), 32768), 1):
            chunk = data[offset:offset + 32768]
            entries.append(entry({"schema": "baowu.reportDataChunk/v1", "encoding": "base64", "resultId": "dataset-1",
                                  "offset": offset, "sha256": digest, "totalBytes": len(data), "byteLength": len(chunk),
                                  "data": base64.b64encode(chunk).decode()}, "report_data_read", index))
        client = self.client(entries)
        self.assertEqual(client(source="finance-reports", operation="YFZK_RPT01", arguments={"params": {}}), expected)
        self.assertEqual(len(client.calls[0]["sourceResultRefs"]), len(entries))

    def test_missing_and_foreign_chunks_require_native_read_without_reacquisition(self):
        data = b"[0]"
        digest = hashlib.sha256(data).hexdigest()
        acquired = document(None, provision="read_required", payloadRef={"readTool": "report_data_read", "resultId": "dataset-1", "sha256": digest, "byteLength": 3, "encoding": "json-utf8"})
        chunk = {"schema": "baowu.reportDataChunk/v1", "encoding": "base64", "resultId": "dataset-1", "offset": 0, "sha256": digest,
                 "totalBytes": 3, "byteLength": 3, "data": base64.b64encode(data).decode()}
        client = self.client([entry(acquired), entry(chunk, "report_data_read", 1, "another-server")])
        prepared = pending_inputs(client, [call_spec("finance-reports", "YFZK_RPT01", {"params": {}})])
        self.assertEqual(prepared["calls"], [{"tool": "report_data_read", "arguments": {"resultId": "dataset-1", "offset": 0, "length": 3}}])

    def test_changed_readback_bytes_are_rejected_by_full_digest(self):
        digest = hashlib.sha256(b"[0]").hexdigest()
        acquired = document(None, provision="read_required", payloadRef={"readTool": "report_data_read", "resultId": "dataset-1", "sha256": digest, "byteLength": 3, "encoding": "json-utf8"})
        changed = {"schema": "baowu.reportDataChunk/v1", "encoding": "base64", "resultId": "dataset-1", "offset": 0,
                   "sha256": digest, "totalBytes": 3, "byteLength": 3, "data": base64.b64encode(b"[1]").decode()}
        client = self.client([entry(acquired), entry(changed, "report_data_read", 1)])
        with self.assertRaisesRegex(ReportDataError, "SHA-256"):
            client(source="finance-reports", operation="YFZK_RPT01", arguments={"params": {}})

    def test_request_scope_and_json_types_must_match(self):
        client = self.client([entry(document([], {"params": {"companyCode": ["A"], "flag": False}}))])
        requested = {"params": {"companyCode": ["B"], "flag": 0}}
        with self.assertRaises(ReportDataError) as error:
            client(source="finance-reports", operation="YFZK_RPT01", arguments=requested)
        self.assertEqual(error.exception.category, "missing_source_result")
        self.assertEqual(error.exception.required_calls, [call_spec("finance-reports", "YFZK_RPT01", requested)])
        self.assertEqual(client.calls[0]["status"], "failed")

    def test_conflicting_results_are_not_selected_by_order_or_age(self):
        client = self.client([entry(document([{"v": 1}])), entry(document([{"v": 2}]), index=1)])
        with self.assertRaisesRegex(ReportDataError, "冲突"):
            client(source="finance-reports", operation="YFZK_RPT01", arguments={"params": {}})

    def test_input_requires_runtime_bundle_and_mcp_producer(self):
        self.path.write_text(json.dumps(document([])))
        with self.assertRaises(ReportDataError): ReportDataClient(input_file=self.path)
        invalid = entry(document([]))
        invalid["source"]["toolName"] = "computer_write_file"
        with self.assertRaises(ReportDataError): self.client([invalid])

    def test_unattributed_remote_rejection_stays_source_failure_and_never_requests_reacquisition(self):
        failed = entry({"schema": "baowu.reportDataError/v1", "code": "upstream_execution_failed", "message": "query rejected", "requestId": "trace-1"})
        failed["value"]["isError"] = True
        failed["value"]["raw"]["isError"] = True
        with self.assertRaises(ReportDataError) as error:
            self.client([failed])
        self.assertEqual(error.exception.category, "upstream_execution_failed")
        self.assertEqual(error.exception.request_id, "trace-1")
        self.assertEqual(error.exception.required_calls, [])

    def test_audit_error_bound_to_one_request_is_not_a_missing_source_or_a_success(self):
        args = {"billNos": ["B1"], "companyCode": []}
        spec = call_spec("supplier-attachments", "S_BZ_OC_995", args)
        failed = entry({"schema": "baowu.reportDataError/v1", **spec["arguments"],
                        "code": "upstream_protocol_invalid", "message": "invalid flags", "requestId": "trace"})
        failed["value"]["isError"] = failed["value"]["raw"]["isError"] = True
        client = self.client([failed])
        status = pending_inputs(client, [spec])
        self.assertEqual(status["status"], "ready_with_source_failures")
        self.assertEqual(status["calls"], [])
        self.assertEqual(status["sourceErrors"][0]["sourceResultRef"], failed["sourceResultRef"])
        self.assertFalse(client.has(call_spec("supplier-attachments", "S_BZ_OC_995", {**args, "billNos": ["B2"]})))
        self.assertFalse(client.has(call_spec("supplier-attachments", "S_BZ_OC_996", args)))

    def test_attributed_failure_uses_exact_producer_arguments_and_preserves_partial_input_state(self):
        arguments = {"busiName": "Fixture", "offset": 0}
        failed = entry({"schema": "baowu.reportDataError/v1", "code": "upstream_execution_failed", "message": "query rejected", "requestId": "trace-1"})
        failed["value"]["isError"] = True
        failed["value"]["raw"]["isError"] = True
        failed["value"]["raw"]["structuredContent"].update(source="enterprise-info", operation="zYCWZBList", arguments=arguments)
        client = self.client([failed])
        spec = call_spec("enterprise-info", "zYCWZBList", arguments)
        result = pending_inputs(client, [spec])
        self.assertEqual(result["status"], "ready_with_source_failures")
        self.assertEqual(result["calls"], [])
        self.assertEqual(result["sourceErrors"][0]["requestId"], "trace-1")
        with self.assertRaises(ReportDataError) as error:
            client(**spec["arguments"])
        self.assertEqual(error.exception.category, "upstream_execution_failed")
        self.assertEqual(error.exception.operation, "zYCWZBList")

    def test_enterprise_financial_partial_report_keeps_attributed_source_failure(self):
        from report_agent_runtime.mock_data import mock_call
        arguments = {"busiName": "模拟企业有限公司", "offset": 0}
        good = entry(document(mock_call("enterprise-info", "zCFZBList", arguments), arguments,
                              source="enterprise-info", operation="zCFZBList"))
        failed = entry({"schema": "baowu.reportDataError/v1", "code": "upstream_execution_failed", "message": "fixture financial rejection", "requestId": "trace-2"}, index=1)
        failed["value"]["isError"] = True
        failed["value"]["raw"]["isError"] = True
        failed["value"]["raw"]["structuredContent"].update(source="enterprise-info", operation="zYCWZBList", arguments=arguments)
        bundle(self.path, [good, failed])
        script = Path(__file__).resolve().parents[1] / "agents/report-agent/skills/enterprise-info-query/scripts/run_report.py"
        output = Path(self.temp.name) / "partial.html"
        request = json.dumps({"enterpriseName": "模拟企业有限公司", "mode": "financial"})
        result = subprocess.run([sys.executable, str(script), "query", "--request-json", request, "--input-file", str(self.path), "--output", str(output)],
                                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(script.parents[3] / "python"), "AGENTLOOP_WORKSPACE_ROOT": self.temp.name}, text=True, capture_output=True)
        self.assertEqual(result.returncode, 2, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt["status"], "partial", result.stdout)
        self.assertTrue(output.is_file())
        self.assertIn("fixture financial rejection", receipt["result"]["source_errors"]["zYCWZBList"])
        self.assertEqual(next(call for call in receipt["mcpCalls"] if call["status"] == "failed")["error"]["requestId"], "trace-2")

    def test_large_result_index_follows_only_hash_bound_runtime_materializations(self):
        child = Path(self.temp.name) / "batch.json"
        bundle(child, [entry(document([{"v": 0}]))])
        index = {"sourceResultRef": {"schema": "agentloop.resultRef/v1", "resultId": "rr_materialization"},
                 "source": {"kind": "tool", "toolName": "materialize_result_json", "sha256": "a" * 64},
                 "value": {"schema": "agentloop.runtimeResultMaterialization/v2", "artifact": {"path": "batch.json", "sha256": hashlib.sha256(child.read_bytes()).hexdigest()}}}
        bundle(self.path, [index])
        with patch.dict(os.environ, {"AGENTLOOP_WORKSPACE_ROOT": self.temp.name}):
            client = ReportDataClient(input_file=self.path)
            self.assertEqual(client(source="finance-reports", operation="YFZK_RPT01", arguments={"params": {}}), [{"v": 0}])
            child.write_text(child.read_text() + "\n")
            with self.assertRaisesRegex(ReportDataError, "版本改变"):
                ReportDataClient(input_file=self.path)

    def test_old_credentials_cannot_restore_script_network_path(self):
        with patch.dict(os.environ, {"AGENTLOOP_MCP_URL": "http://127.0.0.1:9000/mcp", "AGENTLOOP_MCP_TOKEN": "old-secret"}, clear=True), \
                patch.object(socket, "create_connection", side_effect=AssertionError("no legacy connection")):
            with self.assertRaises(ReportDataError) as error:
                ReportDataClient()(source="enterprise-info", operation="search", arguments={"busiName": "Fixture"})
        self.assertEqual(error.exception.category, "missing_source_result")
        self.assertNotIn("old-secret", str(error.exception))

    def test_old_direct_http_mode_stays_rejected(self):
        with self.assertRaises(ValueError):
            ReportDataClient({"mode": "http", "sources": {"finance-reports": {"url": "https://invalid.test"}}})


if __name__ == "__main__":
    unittest.main()
