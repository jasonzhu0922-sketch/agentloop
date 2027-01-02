import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "hr_report_data.py"
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "python"))
from report_agent_runtime import mcp_client
SPEC = importlib.util.spec_from_file_location("hr_report_data", SCRIPT)
hr = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hr)


class HrReportDataTests(unittest.TestCase):
    def test_request_accepts_only_the_fixed_metric_catalog(self):
        request = hr.parse_request(json.dumps({"months": {"start": "202509", "end": "202509"}, "metrics": ["在岗员工人数"], "companyScope": "full_company"}))
        self.assertEqual(request["metrics"], ["在岗员工人数"])
        with self.assertRaises(hr.SafeError):
            hr.parse_request(json.dumps({"months": {"start": "202509", "end": "202509"}, "metrics": ["不存在的指标"], "companyScope": "full_company"}))

    def test_request_rejects_sql_and_excessive_month_ranges(self):
        with self.assertRaises(hr.SafeError): hr.parse_request('{"sql":"select 1"}')
        with self.assertRaises(hr.SafeError):
            hr.parse_request(json.dumps({"months": {"start": "202401", "end": "202601"}, "metrics": ["在岗员工人数"], "companyScope": "full_company"}))

    def test_query_consumes_native_runtime_result_and_preserves_identity(self):
        arguments = {"months": {"start": "202509", "end": "202509"}, "metrics": ["在岗员工人数"], "companyScope": "full_company"}
        payload = {"schema": "baowu.reportDataResult/v1", "source": "hr-report", "operation": "query-report", "arguments": arguments,
                   "dataMode": "live", "requestId": "test-source-id", "complete": True, "payload": {"rows": [], "truncated": False}}
        ref = {"schema": "agentloop.resultRef/v1", "resultId": "rr_hr_native"}
        bundle = {"schema": "agentloop.runtimeResultEvidenceBundle/v1", "sources": [{"sourceResultRef": ref,
            "source": {"kind": "tool", "toolName": "mcp_selected_report_data_call", "sha256": "a" * 64},
            "value": {"schema": "agentloop.mcpToolResult/v1", "serverKey": "selected", "toolName": "report_data_call",
                      "raw": {"isError": False, "structuredContent": payload}, "isError": False}}]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "result.json"
            path.write_text(json.dumps(bundle), encoding="utf-8")
            with mock.patch.object(hr, "_source_input_file", str(path)):
                result = hr.report_data_call("query-report", arguments)
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["sourceRequestId"], "test-source-id")
        self.assertEqual(result["sourceResultRefs"], [ref])

    def test_missing_platform_binding_fails_without_direct_api_fallback(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(hr.SafeError, "缺少"):
                hr.report_data_call("latest-period", {})

    def test_catalog_and_query_result_keep_receipt_contract(self):
        self.assertEqual(hr.describe_catalog()["schema"], "agentloop.hrReportData/v1")
        with mock.patch.object(hr, "report_data_call", return_value={"rows": [], "dataMode": "live"}):
            result = hr.query_report({"months": {"start": "202509", "end": "202509"}, "metrics": ["在岗员工人数"], "companyScope": "full_company"})
        self.assertEqual(result["evidenceReceipt"]["dataMode"], "live")
        self.assertEqual(result["analysisInputContract"]["rowsPath"], "$.rows")


if __name__ == "__main__":
    unittest.main()
