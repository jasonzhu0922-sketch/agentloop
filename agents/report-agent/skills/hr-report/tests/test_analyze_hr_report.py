"""Regression tests for HR report derived facts."""

import importlib.util
import json
import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "analyze_hr_report.py"
SPEC = importlib.util.spec_from_file_location("analyze_hr_report", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def raw_row(month, code, name, metric, amount):
    return {
        "month": month,
        "organization_code": code,
        "organization_name": name,
        "metric": metric,
        "amount": amount,
    }


class HrReportAnalysisTests(unittest.TestCase):
    def test_receipts_index_full_facts_without_copying_statistics(self):
        source = {
            "schema": "agentloop.hrReportData/v1", "action": "query-report", "dataMode": "mock",
            "rows": [raw_row("202509", "TEST", "测试公司", metric, amount) for metric, amount in {
                "在岗员工人数": 1000, "35岁以下职工人数": 200,
                "中共党员人数": 500, "未评职称": 100, "初级职称": 200,
                "中级职称": 500, "高级职称": 100,
            }.items()],
            "truncated": True, "evidenceReceipt": {"receiptId": "source-identity"},
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "source.json"
            path.write_text(json.dumps(source))
            argv = ["python3", str(SCRIPT), "--input-file", str(path)]
            plain = json.loads(subprocess.run(argv, check=True, capture_output=True, text=True).stdout)
            raw = subprocess.run(argv + ["--business-context", "用户提供的业务背景"], check=True, capture_output=True, text=True).stdout
            result = json.loads(raw)
        self.assertEqual(plain["facts"]["analysis"]["factCatalog"], [])
        self.assertEqual(raw.count('"factCatalog":'), 1)
        self.assertNotIn("analysisDeliveryFacts", raw)
        analysis = result["facts"]["analysis"]
        index = analysis["interpretationIndex"]
        self.assertEqual(index["rowCount"], len(analysis["factCatalog"]))
        for row, fact in zip(index["rows"], analysis["factCatalog"]):
            mapped = dict(zip(index["columns"], row))
            self.assertEqual(index["organizations"][mapped.pop("organizationCode")], fact["organization"])
            self.assertEqual({key: value for key, value in mapped.items() if value is not None},
                             {key: value for key, value in fact.items() if key != "organization" and value is not None})
        for receipt in (result["evidenceReceipt"], analysis["evidenceReceipt"]):
            manifest = receipt["deliveryFacts"]
            self.assertEqual(manifest["sourceReceiptId"], "source-identity")
            self.assertEqual(manifest["analysisPath"], "$.facts.analysis")
            self.assertEqual(manifest["dataMode"], "mock")
            self.assertNotIn("factCatalog", manifest)
            self.assertNotIn("metricSeries", manifest)
            self.assertEqual(manifest["sections"]["metricSeries"]["totalCount"], 7)
            self.assertLess(len(json.dumps(receipt)), 3000)
        self.assertEqual(analysis["inputQuality"]["validRowCount"], 7)
        combined = next(fact for fact in analysis["factCatalog"] if fact["label"] == "中级及以上职称")
        self.assertEqual((combined["amount"], combined["denominator"]), (600, 900))
        self.assertAlmostEqual(combined["value"], 2 / 3)
        self.assertTrue(any("截断" in caveat for caveat in result["caveats"]))
        self.assertTrue(any("模拟数据" in caveat for caveat in result["caveats"]))
        ratios = {item["ratio"]: item["value"] for item in analysis["subsetRatios"]["items"]}
        self.assertEqual(ratios, {"youth_share": .2, "party_member_share": .5})
        content = {k: v for k, v in analysis.items() if k != "evidenceReceipt"}
        self.assertEqual(MODULE.analysis_receipt(content)["receiptId"], analysis["evidenceReceipt"]["receiptId"])
        content["businessContext"] = "其他业务背景"
        self.assertNotEqual(MODULE.analysis_receipt(content)["receiptId"], analysis["evidenceReceipt"]["receiptId"])

    def test_declared_actions_execute_through_materialized_analysis_to_html(self):
        skill_root = SCRIPT.parent.parent
        executors = json.loads((skill_root / "agentloop.executors.json").read_text())["executors"]
        executor = next(item for item in executors if item["id"] == "hr-report-analysis")
        source = {
            "schema": "agentloop.hrReportData/v1", "action": "query-report", "dataMode": "live",
            "rows": [
                raw_row("202509", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 1000),
                raw_row("202509", "BWSS", "宝武共享服务有限公司", "35岁以下职工人数", 180),
                raw_row("202509", "BWSS", "宝武共享服务有限公司", "中共党员人数", 520),
            ],
            "evidenceReceipt": {"receiptId": "declared-action-source"},
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_path = root / "source.json"
            input_path.write_text(json.dumps({
                "schema": "agentloop.runtimeResultEvidenceBundle/v1",
                "sources": [{"value": {"exitCode": 0, "stdout": json.dumps(source)}}],
            }))
            environment = {**os.environ, "AGENTLOOP_WORKSPACE_ROOT": directory}
            for action in executor["actions"]:
                with self.subTest(action=action["id"]):
                    argv = [arg.replace("{{input-file}}", str(input_path)).replace(
                        "{{business-context}}", "主营人事管理服务"
                    ) for arg in action["args"]]
                    result = subprocess.run(
                        [executor["command"], str(skill_root / executor["script"]), *argv],
                        check=True, capture_output=True, text=True, env=environment,
                    )
                    bundle = root / (action["id"] + ".json")
                    bundle.write_text(json.dumps({
                        "schema": "agentloop.runtimeResultEvidenceBundle/v1",
                        "sources": [{"value": {"exitCode": 0, "stdout": result.stdout}}],
                    }))
                    output = root / (action["id"] + ".html")
                    render_args = ["python3", str(SCRIPT.with_name("render_hr_report.py")), "render-report", "--input-file", str(bundle), "--output", str(output)]
                    if action["id"] == "analyze-report-with-context":
                        analysis = json.loads(result.stdout)["facts"]["analysis"]
                        interpretation_path = root / "interpretation.json"
                        interpretation_path.write_text(json.dumps({
                            "schema": "agentloop.hrReportInterpretation/v1",
                            "analysisReceiptId": analysis["evidenceReceipt"]["receiptId"],
                            "businessContext": analysis["businessContext"],
                            "sections": [{"topic": "人事管理服务", "factIds": [analysis["factCatalog"][0]["id"]], "interpretation": "结合岗位工作量评估人才配置。", "recommendation": "核验服务岗位职责。", "limitation": "汇总数据缺少岗位职责。"}],
                        }, ensure_ascii=False))
                        validated_digest = hashlib.sha256(interpretation_path.read_bytes()).hexdigest()
                        render_args[2] = "render-report-with-interpretation"
                        render_args.extend([
                            "--interpretation-file", str(interpretation_path),
                            "--validated-interpretation-sha256", validated_digest,
                        ])
                    receipt = json.loads(subprocess.run(render_args, check=True, capture_output=True, text=True, env=environment).stdout)
                    self.assertEqual(receipt["dataMode"], "live")
                    rendered = output.read_text()
                    self.assertIn("18.00%", rendered)
                    self.assertIn("52.00%", rendered)
                    if action["id"] == "analyze-report-with-context":
                        self.assertIn("业务背景解读", rendered)
            for args in (["analyze-report-with-context"], ["unsupported-action"]):
                result = subprocess.run([
                    "python3", str(SCRIPT), *args, "--input-file", str(input_path),
                ], capture_output=True, text=True, env=environment)
                self.assertEqual(result.returncode, 2)

    def test_complete_gender_dimension_produces_shares(self):
        rows, invalid = MODULE.normalize_rows([
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "男职工人数", 600),
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "女职工人数", 400),
        ])
        values, duplicates = MODULE.aggregate_rows(rows)
        distributions = MODULE.build_distributions(values)

        self.assertEqual(invalid, 0)
        self.assertEqual(duplicates, 0)
        self.assertEqual(len(distributions), 1)
        self.assertEqual(distributions[0]["dimension"], "gender")
        self.assertEqual(distributions[0]["total"], 1000)
        self.assertEqual([item["share"] for item in distributions[0]["items"]], [0.6, 0.4])

    def test_incomplete_dimension_does_not_invent_a_distribution(self):
        rows, _ = MODULE.normalize_rows([
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "男职工人数", 600),
        ])
        values, _ = MODULE.aggregate_rows(rows)
        self.assertEqual(MODULE.build_distributions(values), [])

    def test_youth_and_party_rates_require_the_same_workforce_denominator(self):
        rows, _ = MODULE.normalize_rows([
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 1000),
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "35岁以下职工人数", 250),
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "中共党员人数", 300),
        ])
        values, _ = MODULE.aggregate_rows(rows)
        ratios = MODULE.build_subset_ratios(values)

        self.assertEqual({item["ratio"]: item["value"] for item in ratios}, {
            "youth_share": 0.25,
            "party_member_share": 0.3,
        })

    def test_changes_and_rankings_keep_company_and_headquarters_separate(self):
        rows, _ = MODULE.normalize_rows([
            raw_row("202608", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 900),
            raw_row("202609", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 927),
            raw_row("202609", "BSTA", "中国宝武钢铁集团有限公司", "在岗员工人数", 10000),
            raw_row("202609", "BWSS00", "宝武共享服务有限公司（总部）", "在岗员工人数", 500),
            raw_row("202609", "BSTA00", "宝武集团（总部）", "在岗员工人数", 800),
        ])
        values, _ = MODULE.aggregate_rows(rows)
        series = MODULE.build_metric_series(values)
        rankings = MODULE.build_rankings(values)

        bwss = next(item for item in series if item["organization"]["code"] == "BWSS")
        self.assertEqual(bwss["change"], {"computable": True, "absolute": 27.0, "rate": 0.03, "direction": "up"})
        self.assertEqual({item["scope"] for item in rankings}, {"full_company", "headquarters"})
        self.assertTrue(all(len({entry["organizationCode"].endswith("00") for entry in item["entries"]}) == 1 for item in rankings))

    def test_cli_emits_derived_receipt_and_no_cross_organization_total(self):
        source = {
            "schema": "agentloop.hrReportData/v1",
            "action": "query-report",
            "rows": [
                raw_row("202609", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 927),
                raw_row("202609", "BSTA", "中国宝武钢铁集团有限公司", "在岗员工人数", 10000),
            ],
            "truncated": False,
            "evidenceReceipt": {"receiptId": "hr-source-123"},
        }
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "hr.json"
            source_path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            environment = {**os.environ, "AGENTLOOP_WORKSPACE_ROOT": directory}
            completed = subprocess.run(["python3", str(SCRIPT), "--input-file", str(source_path)], check=True, capture_output=True, text=True, env=environment)

        result = json.loads(completed.stdout)
        self.assertEqual(result["schema"], "agentloop.commandComputation/v1")
        self.assertEqual(result["inputRefs"], [{"path": "hr.json"}])
        analysis = result["facts"]["analysis"]
        self.assertEqual(analysis["derivedFrom"]["sourceReceiptId"], "hr-source-123")
        self.assertEqual(analysis["evidenceReceipt"]["evidenceKinds"]["satisfied"], ["derived_aggregation"])
        self.assertEqual(analysis["evidenceReceipt"]["deliveryFacts"]["kind"], "hr_report_analysis")
        self.assertNotIn("grandTotal", json.dumps(result))
        self.assertTrue(any("未计算跨组织总人数" in caveat for caveat in analysis["calculationCaveats"]))

    def test_cli_preserves_data_mode_context_and_stable_fact_references(self):
        rows = [
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 1000),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "35岁以下职工人数", 180),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "中共党员人数", 520),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "操作岗位", 10),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "技术岗位", 930),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "管理岗位", 60),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "大专以下职工人数", 10),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "大专", 100),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "本科", 700),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "硕士", 180),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "博士", 10),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "未评职称", 200),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "初级职称", 200),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "中级职称", 500),
            raw_row("202509", "BWSS", "宝武共享服务有限公司", "高级职称", 100),
        ]
        source = {"schema": "agentloop.hrReportData/v1", "action": "query-report", "dataMode": "live", "rows": rows, "truncated": False, "evidenceReceipt": {"receiptId": "live-source"}}
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "hr.json"
            source_path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            completed = subprocess.run([
                "python3", str(SCRIPT), "--input-file", str(source_path),
                "--business-context", "主营财务共享服务、数据资产服务、人事管理服务",
            ], check=True, capture_output=True, text=True, env={**os.environ, "AGENTLOOP_WORKSPACE_ROOT": directory})
        analysis = json.loads(completed.stdout)["facts"]["analysis"]
        self.assertEqual(analysis["derivedFrom"]["dataMode"], "live")
        self.assertEqual(analysis["businessContext"], "主营财务共享服务、数据资产服务、人事管理服务")
        self.assertNotIn("businessInterpretation", analysis)
        facts = analysis["factCatalog"]
        self.assertEqual(len({fact["id"] for fact in facts}), len(facts))
        self.assertTrue(any(fact["kind"] == "ratio" and fact["value"] == 0.18 for fact in facts))

    def test_cli_accepts_runtime_materialized_result_bundle(self):
        source = {
            "schema": "agentloop.hrReportData/v1",
            "action": "query-report",
            "rows": [raw_row("202609", "BWSS", "宝武共享服务有限公司", "在岗员工人数", 1000)],
            "truncated": False,
            "evidenceReceipt": {"receiptId": "materialized-source-1"},
        }
        bundle = {
            "schema": "agentloop.runtimeResultEvidenceBundle/v1",
            "sources": [{
                "sourceResultRef": {"schema": "agentloop.resultRef/v1", "resultId": "rr_1234567890abcdef"},
                "source": {"kind": "tool", "resultSchema": "agentloop.hrReportData/v1", "sha256": "a" * 64},
                "value": {"exitCode": 0, "stdout": json.dumps(source, ensure_ascii=False), "stderr": ""},
            }],
        }
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "materialized.json"
            source_path.write_text(json.dumps(bundle, ensure_ascii=False), encoding="utf-8")
            environment = {**os.environ, "AGENTLOOP_WORKSPACE_ROOT": directory}
            completed = subprocess.run(["python3", str(SCRIPT), "--input-file", str(source_path)], check=True, capture_output=True, text=True, env=environment)

        result = json.loads(completed.stdout)
        self.assertEqual(result["schema"], "agentloop.commandComputation/v1")
        self.assertEqual(result["facts"]["analysis"]["derivedFrom"]["sourceReceiptId"], "materialized-source-1")



if __name__ == "__main__":
    unittest.main()
