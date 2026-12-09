"""Regression tests for deterministic HR HTML delivery."""

import json
import hashlib
import subprocess
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "render_hr_report.py"
EXECUTORS = Path(__file__).resolve().parents[1] / "agentloop.executors.json"


class HrReportHtmlTests(unittest.TestCase):
    def test_interpreted_executor_action_matches_the_cli_action(self):
        executors = json.loads(EXECUTORS.read_text(encoding="utf-8"))["executors"]
        html_executor = next(item for item in executors if item["id"] == "hr-report-html")
        action = next(item for item in html_executor["actions"] if item["id"] == "render-report-with-interpretation")

        self.assertEqual(action["args"][0], action["id"])
        self.assertIn("--interpretation-file", action["args"])
        self.assertIn("--validated-interpretation-sha256", action["args"])

    def test_analysis_json_renders_self_contained_html_with_verified_facts(self):
        source = {
            "schema": "agentloop.hrReportAnalysis/v1",
            "inputQuality": {"rawRowCount": 5, "validRowCount": 5, "invalidRowCount": 0, "duplicateGrainRowCount": 0, "aggregatedGrainCount": 5},
            "metricSeries": {"items": [{
                "organization": {"code": "BWSS", "name": "宝武共享服务有限公司", "scope": "full_company"},
                "metric": "在岗员工人数", "observations": [{"month": "202609", "amount": 1000}],
                "change": {"computable": False, "absolute": None, "rate": None, "direction": None},
            }]},
            "distributions": {"items": [{
                "month": "202609", "organization": {"code": "BWSS", "name": "宝武共享服务有限公司", "scope": "full_company"},
                "dimension": "gender", "total": 1000,
                "items": [{"metric": "男职工人数", "amount": 600, "share": 0.6}, {"metric": "女职工人数", "amount": 400, "share": 0.4}],
            }]},
            "subsetRatios": {"items": [{
                "month": "202609", "organization": {"code": "BWSS", "name": "宝武共享服务有限公司", "scope": "full_company"},
                "ratio": "youth_share", "numerator": 250, "denominator": 1000, "value": 0.25, "computable": True,
            }]},
            "rankings": {"items": []},
            "derivedFrom": {"dataMode": "live"},
            "calculationCaveats": ["月度汇总不能解释人员流入流出。"],
            "evidenceReceipt": {"receiptId": "analysis-receipt-1"},
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_path = root / "analysis.json"
            output_path = root / "report.html"
            input_path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            result = subprocess.run(["python3", str(SCRIPT), "render-report", "--input-file", str(input_path), "--output", str(output_path)], check=True, capture_output=True, text=True)
            receipt = json.loads(result.stdout)
            rendered = output_path.read_text(encoding="utf-8")

        self.assertEqual(receipt["schema"], "agentloop.hrReportHtmlDelivery/v1")
        self.assertEqual(receipt["sourceReceiptId"], "analysis-receipt-1")
        self.assertEqual(receipt["dataMode"], "live")
        self.assertIn("宝武共享服务有限公司", rendered)
        self.assertIn("1,000", rendered)
        self.assertIn("60.00%", rendered)
        self.assertIn("25.00%", rendered)
        self.assertIn("数据模式：live", rendered)
        self.assertNotIn("模拟数据，仅供演示", rendered)
        self.assertIn("<style>", rendered)
        self.assertNotIn("https://", rendered)

    def test_markdown_input_is_escaped_and_rendered_as_presentation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_path = root / "analysis.md"
            output_path = root / "report.html"
            input_path.write_text("# 员工分析\n\n- 青年员工率：25%\n- 原始文本：<script>alert(1)</script>\n", encoding="utf-8")
            subprocess.run(["python3", str(SCRIPT), "render-report", "--input-file", str(input_path), "--output", str(output_path)], check=True, capture_output=True, text=True)
            rendered = output_path.read_text(encoding="utf-8")

        self.assertIn("员工分析", rendered)
        self.assertIn("青年员工率：25%", rendered)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", rendered)
        self.assertNotIn("<script>alert(1)</script>", rendered)

    def test_command_computation_envelope_is_unwrapped_for_rendering(self):
        analysis = {
            "schema": "agentloop.hrReportAnalysis/v1",
            "metricSeries": {"items": []},
            "distributions": {"items": []},
            "subsetRatios": {"items": [{
                "month": "202609", "organization": {"name": "宝武共享服务有限公司"},
                "ratio": "party_member_share", "numerator": 300, "denominator": 1000,
                "value": 0.3, "computable": True,
            }]},
            "rankings": {"items": []},
            "calculationCaveats": [],
            "evidenceReceipt": {"receiptId": "analysis-receipt-envelope"},
        }
        source = {
            "schema": "agentloop.commandComputation/v1",
            "inputRefs": [{"path": "source.json"}],
            "facts": {"analysis": analysis},
            "caveats": [],
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_path = root / "computation.json"
            output_path = root / "report.html"
            input_path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            result = subprocess.run(["python3", str(SCRIPT), "render-report", "--input-file", str(input_path), "--output", str(output_path)], check=True, capture_output=True, text=True)
            receipt = json.loads(result.stdout)
            rendered = output_path.read_text(encoding="utf-8")

        self.assertEqual(receipt["sourceKind"], "command_computation")
        self.assertEqual(receipt["sourceReceiptId"], "analysis-receipt-envelope")
        self.assertIn("30.00%", rendered)

    def test_materialized_analysis_result_bundle_is_unwrapped_for_rendering(self):
        analysis = {
            "schema": "agentloop.hrReportAnalysis/v1",
            "metricSeries": {"items": []}, "distributions": {"items": []},
            "subsetRatios": {"items": []}, "rankings": {"items": []},
            "calculationCaveats": [], "evidenceReceipt": {"receiptId": "bundle-analysis-1"},
        }
        envelope = {"schema": "agentloop.commandComputation/v1", "inputRefs": [{"path": "source.json"}], "facts": {"analysis": analysis}, "caveats": []}
        materialized = {"schema": "agentloop.runtimeResultEvidenceBundle/v1", "sources": [{"value": {"exitCode": 0, "stdout": json.dumps(envelope), "stderr": ""}}]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_path = root / "analysis-bundle.json"
            output_path = root / "report.html"
            input_path.write_text(json.dumps(materialized, ensure_ascii=False), encoding="utf-8")
            receipt = json.loads(subprocess.run(["python3", str(SCRIPT), "render-report", "--input-file", str(input_path), "--output", str(output_path)], check=True, capture_output=True, text=True).stdout)

        self.assertEqual(receipt["sourceKind"], "command_computation")
        self.assertEqual(receipt["sourceReceiptId"], "bundle-analysis-1")
    def test_business_interpretation_is_required_and_bound_to_the_exact_analysis(self):
        source = {
            "schema": "agentloop.hrReportAnalysis/v1", "businessContext": "用户提供的任意业务方向",
            "metricSeries": {"items": []}, "distributions": {"items": []},
            "subsetRatios": {"items": []}, "rankings": {"items": []},
            "factCatalog": [{"id": "f1", "organization": {"name": "测试组织"}, "month": "202509", "label": "在岗员工人数", "amount": 100, "kind": "amount"}],
            "evidenceReceipt": {"receiptId": "analysis-1"}, "dataMode": "live",
        }
        narrative = {"schema": "agentloop.hrReportInterpretation/v1", "analysisReceiptId": "analysis-1", "businessContext": source["businessContext"],
                     "sections": [{"topic": "任意业务方向", "factIds": ["f1"], "interpretation": "现有规模需要结合业务工作量核验配置。", "recommendation": "核对业务量与岗位配置。", "limitation": "缺少工作量和技能数据。"}]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); inp = root / "a.json"; prose = root / "i.json"; out = root / "report.html"
            inp.write_text(json.dumps(source, ensure_ascii=False))
            args = ["python3", str(SCRIPT), "render-report", "--input-file", str(inp), "--output", str(out)]
            missing = subprocess.run(args, capture_output=True, text=True)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("--interpretation-file", missing.stderr)
            self.assertFalse(out.exists())
            for change in [{"analysisReceiptId": "stale"}, {"sections": []}, {"businessContext": "改写背景"}, {"sections": [{**narrative["sections"][0], "factIds": ["missing"]}]}]:
                prose.write_text(json.dumps({**narrative, **change}, ensure_ascii=False))
                digest = hashlib.sha256(prose.read_bytes()).hexdigest()
                bad = subprocess.run(args + ["--interpretation-file", str(prose), "--validated-interpretation-sha256", digest], capture_output=True, text=True)
                self.assertNotEqual(bad.returncode, 0)
                self.assertFalse(out.exists())
            prose.write_text(json.dumps(narrative, ensure_ascii=False))
            digest = hashlib.sha256(prose.read_bytes()).hexdigest()
            interpreted_args = ["python3", str(SCRIPT), "render-report-with-interpretation", "--input-file", str(inp), "--output", str(out), "--interpretation-file", str(prose), "--validated-interpretation-sha256", digest]
            good = subprocess.run(interpreted_args, check=True, capture_output=True, text=True)
            self.assertEqual(json.loads(good.stdout)["interpretationTopics"], ["任意业务方向"])
            rendered = out.read_text()
            for term in ["业务背景解读", "100人", "测试组织", "业务工作量", "管理建议", "判断边界"]:
                self.assertIn(term, rendered)
            self.assertNotIn("模拟数据，仅供演示", rendered)

    def test_malformed_interpretation_reports_json_location_and_does_not_create_html(self):
        source = {
            "schema": "agentloop.hrReportAnalysis/v1",
            "businessContext": "主营财务共享服务",
            "metricSeries": {"items": []}, "distributions": {"items": []},
            "subsetRatios": {"items": []}, "rankings": {"items": []},
            "factCatalog": [{"id": "f1", "organization": {"name": "测试组织"}, "month": "202509", "label": "在岗员工人数", "amount": 100, "kind": "amount"}],
            "evidenceReceipt": {"receiptId": "analysis-malformed"},
        }
        malformed = """{
  \"schema\": \"agentloop.hrReportInterpretation/v1\",
  \"analysisReceiptId\": \"analysis-malformed\",
  \"businessContext\": \"主营财务共享服务\",
  \"sections\": [{
    \"topic\": \"财务共享服务\",
    \"factIds\": [\"f1\"],
    \"interpretation\": \"需要结合业务量核验配置。',
    \"recommendation\": \"核验岗位工作量。\",
    \"limitation\": \"缺少工作量数据。\"
  }]
}"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inp = root / "analysis.json"
            prose = root / "interpretation.json"
            out = root / "report.html"
            inp.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            prose.write_text(malformed, encoding="utf-8")

            result = subprocess.run([
                "python3", str(SCRIPT), "render-report-with-interpretation",
                "--input-file", str(inp), "--interpretation-file", str(prose),
                "--validated-interpretation-sha256", hashlib.sha256(prose.read_bytes()).hexdigest(),
                "--output", str(out),
            ], capture_output=True, text=True)
            output_created = out.exists()

        self.assertEqual(result.returncode, 2)
        error = json.loads(result.stderr)
        self.assertEqual(error["schema"], "agentloop.hrReportHtmlDeliveryError/v1")
        self.assertIn("业务解读 JSON 语法错误", error["error"])
        self.assertIn("第 8 行", error["error"])
        self.assertFalse(output_created)

    def test_interpretation_rewrite_invalidates_the_structured_validation_hash(self):
        source = {
            "schema": "agentloop.hrReportAnalysis/v1", "businessContext": "主营人事管理服务",
            "metricSeries": {"items": []}, "distributions": {"items": []},
            "subsetRatios": {"items": []}, "rankings": {"items": []},
            "factCatalog": [{"id": "f1", "organization": {"name": "测试组织"}, "month": "202509", "label": "在岗员工人数", "amount": 100, "kind": "amount"}],
            "evidenceReceipt": {"receiptId": "analysis-hash"},
        }
        narrative = {
            "schema": "agentloop.hrReportInterpretation/v1", "analysisReceiptId": "analysis-hash",
            "businessContext": source["businessContext"],
            "sections": [{"topic": "人事管理服务", "factIds": ["f1"], "interpretation": "该判断为待核验推断。", "recommendation": "核验岗位职责。", "limitation": "缺少岗位明细。"}],
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); inp = root / "analysis.json"; prose = root / "interpretation.json"; out = root / "report.html"
            inp.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            prose.write_text(json.dumps(narrative, ensure_ascii=False), encoding="utf-8")
            validated_digest = hashlib.sha256(prose.read_bytes()).hexdigest()
            prose.write_text(json.dumps({**narrative, "extra": "rewritten"}, ensure_ascii=False), encoding="utf-8")
            result = subprocess.run([
                "python3", str(SCRIPT), "render-report-with-interpretation",
                "--input-file", str(inp), "--interpretation-file", str(prose),
                "--validated-interpretation-sha256", validated_digest, "--output", str(out),
            ], capture_output=True, text=True)
            output_created = out.exists()

        self.assertEqual(result.returncode, 2)
        self.assertIn("结构化校验后发生变化", json.loads(result.stderr)["error"])
        self.assertFalse(output_created)



if __name__ == "__main__":
    unittest.main()
