"""Record each original failure against the final full-suite evidence."""
import json
import shutil
from collections import Counter
from pathlib import Path

audit = Path(__file__).resolve().parent
baseline = json.loads((audit / "category5-batch-triage.json").read_text())
events_path = Path("/tmp/agentloop-category6-final-events.jsonl")
events = [json.loads(line) for line in events_path.read_text().splitlines() if line.startswith("{")]
summary = [event["data"] for event in events if event["type"] == "test:summary" and "file" not in event["data"]][-1]
files = {Path(event["data"]["file"]).name: event["data"] for event in events
         if event["type"] == "test:summary" and "file" in event["data"]}
failures = [event for event in events if event["type"] == "test:fail"]

# Original order is fixed by the archived category5 remaining list, not by new line numbers.
reasons = [
    ("file_surface_authority", "旧测试要求纯会话叶自动获得文件登记能力。改为明确的 CSV 目标与文件生成能力，保留登记后模型故障、已归档文件可下载及不额外要求 QA 的验证。"),
    ("goal_replan_results", "退役 Plan QA／局部修订夹具改用 submit_recovery_replan 和显式选择两个源 Result；保留授权、完整性、部分窗口、下游发布 lineage 及零重新取数。"),
    ("goal_replan_results", "在相同当前重规划链中提交 fabricated=99，再用用户要求与选定源 Result 拒绝它；核对一次失败后 grounded=42 获批，不能用 Plan QA 代替结果评估。"),
    ("goal_replan_results", "生产者声明 assessmentResult；90KB 精确文本形成 read_required，Assessment 只通过选定 Result 根文本窗口读取末尾 scope。根读取省略 pointer，不能发送非法空字符串或读取执行历史。"),
    ("temporal_diagnostic", "非法 2 月 30 日仍被拒绝；不再匹配旧底层异常文案，明确核对 TemporalScopeFieldError 只诊断 temporalScope.startInclusive。DST、闰年、月末和合法显式区间保留。"),
    ("bounded_recovery", "无已准入 Plan 的 Recovery 不重复 execution working set；另从原 Step 事件重建并证明 fact 语义项仍存在，恢复控制视图保留当前用户权威、unsafe 与 unknown 效果。"),
    ("goal_replan_results", "重建剩余文件生成图并选择唯一 read_source Result，不继承旧 repair 叶或强制上传重读能力。核对源仅读取一次、实际 HTML 内容、登记、独立评估与正式发布身份。"),
    ("exact_source_navigation", "源 continuation 当前先读取省略的对象属性窗口并保留兄弟数组 resume；替换旧 /id 子项预期，继续分别核对 Result pointer、source pointer、固定 sha256 与下一投影。"),
    ("hil_terminal_publication", "不再假设存在已退役 format_matches_request QA 行；核对实际最后评估获批且所有阻塞要求满足，保留 HIL 后目标 accepted、无 open gap 和一次终态交付。"),
    ("package_assertion", "包正文禁止宿主字体的句子允许正常换行；内置 NotoSansSC、OFL、TTFont 和环境根能力检查全部保留。"),
    ("first_pass_v2_selection", "退役全 Plan 重提与 additive 提示文案依赖，改为首次 v2 同时选择源读取和 Result 物化；核对不强制聚合过程或 table_coverage 收据。其他能力纠正测试仍保留。"),
    ("removed_receipt_rejection", "用合法 v2 外层提交 derived_aggregation receipt 字符串，拒绝发生在退役证据类型本身，不能让旧 Draft 外层先失败冒充该检查。"),
    ("catalog_ownership", "已不存在的 data-analysis／HR 应用包不能作为内核依赖。改用明确的合成来源拥有者声明，仍验证一次 v2 Planner 和最终 Admission 不引入无关 HR，保留来源 producer 与工具绑定。"),
    ("catalog_ownership", "使用同一显式合成元数据，在单 builder 和 builder+provider 两种角色下验证普通相关性不强制无关 HR；不再声称验证退役应用包。"),
    ("explicit_test_assessment", "HIL 字面量／权限来源测试显式注入 focused-test assessor，避免普通执行文本冒充默认 model 评估；原用户答复、文件引用和问题前提的权威区分保留。"),
    ("optional_plan_owner", "测试专门覆盖 intent 与 Planner 两个前置输入拥有者，因此显式注入 ModelPlanner；不依赖普通新 Run 必经模型 Plan。保留两文件上传、越权拒绝、SQLite 重开和原 Run 恢复。"),
    ("optional_plan_owner", "同上，明确测试独立 Planner 的 request_planning_input；保留准入前零执行、正式来源与 HIL、两文件精确消费、归档及最终文件交付。未改变默认按需 Plan。"),
    ("package_assertion", "manifest 已携带正式 schemaVersion=agentloop.skillExecutors/v2；补齐整对象预期，继续逐字段验证动作、参数、效果、不可重放和声明契约。基线实际差异不是 scriptPath。"),
    ("guidance_ownership", "profile 标签当前为 guidance-only，替换旧 classification-only 文案；Runtime 授权与完成拥有者、确定性指导和预算检查保留。"),
    ("provider_wire", "Responses 真实发送体现在包含共用的工具调用不输出正文指令；更新唯一 instructions 预期，继续整对象核对 URL、tools、reasoning、include、token 上限与流式请求。"),
    ("bounded_recovery", "精确 omission／negative facts／属性续读继续由执行工作集、原事件重建和两 SDK wire 验证；无 Plan 的恢复控制只读取当前权威，不要求重复整段读状态。stable-prefix 覆盖保留。"),
    ("bounded_recovery", "同上，保留 history-prefix 尾部原生角色、JSON 精度、版本变更与 superseded 检查；不为旧 Recovery 断言增加一份执行上下文。"),
    ("result_repair_without_skill_QA", "以真实 frontend-design 包、正式 HTML 目标、显式写入能力、真实写文件和登记重建。独立 ModelStepAssessor 只比较页面结果与请求，拒绝首个无效描述后通过；精确 Skill 正文在执行与修正时可见且不重复写文件。"),
    ("aggregate_only", "该项仅为上一项父级 subtestsFailed 汇总，不是第二个缺陷；重建为单一当前协议集成测试，保留原始父子失败快照。"),
    ("assessment_result_only", "评估直接检查选定源结果中的 42 与未核实 B，同时明确拒绝 producer_exchange 执行历史读取；保留 reasoning 能力转交、精确当前值与私有推理不出事件。"),
    ("temporal_unit_repair", "固定公历年不能伪装 runtime_clock；测试按当前诊断整体替换 user_explicit 时间规格并核对原边界，保留一次纠正、一次规划及最终交付。"),
    ("temporal_unit_repair", "月 offset/alignment 是完整共享时间规格的决定，改为整体纠正 temporalScope；用户目标、instrument A、source S 和其余候选字段保持，保留首前缀稳定与一次执行。"),
    ("temporal_unit_repair", "同上并保留 checkpoint、SQLite 重开、旧 basis 拒绝、HIL 后有界纠正和同一 Run 完成，不把恢复协议改回零散叶修订。"),
    ("bounded_recovery", "读错误诊断继续在实际下一模型输入、授权更正、精确分页、原事件重建及两协议 wire 中检查；无 Plan Recovery 不复制诊断工作集。跨 owner/run/step 拒绝及文件改版本拒绝保留。"),
    ("bounded_recovery", "同上，history-prefix 的诊断内容、尾部权威与 HOST_SECRET 不泄漏检查继续执行，后续授权及版本拒绝没有移除。"),
    ("goal_replan_results", "通过正式 v2 重规划选择原生成 Result，再读该 Result 并登记原 PNG；保留原版本 hash、work product 迁移、只执行一次生成、结果评估和一次终态交付。"),
    ("executor_real_environment", "macOS /var 与 /private/var 的目录别名比较改为规范 venv 目录+bin/python3；不解引用解释器到宿主。随后真实验证 console command 使用 tools venv、python 使用 primary venv、外部私有文件拒绝。"),
    ("assessment_result_only", "命令步骤明确选择文件/命令执行能力，不能靠 recommendedToolNames 扩权；模型评估改用无 ID semanticRequirements 和选定结果。保留两月精确小数、事实 Result、跨 Step 绑定、原始 stdout 和一次命令执行。"),
    ("publication_contract", "手写低层评估缺失当前 evaluationContractDigest；绑定真实已准入契约后，非阻塞 caveat 可以发布、阻塞冲突仍拒绝。未放松正式发布检查。"),
    ("publication_contract", "同样补齐当前评估契约，再验证终态 Run 的发布 fence；不允许无效夹具在更早契约检查处失败冒充终态验证。"),
    ("exact_skill_carrier", "删除把 load_skill 当作证据引用的自造评估器，复用显式 focused-test assessor；从正式 active_skill_instructions JSON 解码核对未改正文、包身份、命令根和实际脚本输出。"),
    ("catalog_ownership", "旧 agentloop-app 目录已退役，改为当前 report-agent 的四个真实包及八个内置包；保留发现、原文、hash、只读托管复制、渐进披露和完整性检查。"),
    ("catalog_ownership", "不再断言不存在的 data-analysis 应用包可执行；以当前四个业务包验证应用目录拥有 manifest、与内置包不重叠。旧包业务本身未被本轮验证。"),
    ("authorized_native_actions", "loader 仅呈现真实 grant 允许的具名动作。夹具按 skillActionToolName 生成正式身份，并提供内部 command transport grant，保留只读引用根、禁止命令重构及诊断契约。"),
]
assert len(reasons) == len(baseline["remaining"]) == 39
renamed = {
    1: "real RunService injects registration for an admitted file-producing leaf and persists after model failure",
    6: "recovery planning retains current authority and exact unresolved effects without duplicating execution history",
    11: "Planner selects source and materialization once without requiring aggregation-process receipts",
    13: "a declared analysis workflow owns its source acquisition and passes first-turn Planner and final Admission without an HR source",
    23: "real frontend-design retains exact instructions during result repair without Skill QA",
    24: "real frontend-design retains exact instructions during result repair without Skill QA",
    25: "RunService forwards reasoning capability through wrappers and supplies selected results and denies assessment execution-history reads",
    26: "an explicit calendar year is corrected as one temporal unit before planning",
    38: "business workflows are owned by the current report-agent catalog, outside bundled Skills",
}
review = []
for index, (item, (category, reason)) in enumerate(zip(baseline["remaining"], reasons), 1):
    owning = files[Path(item["file"]).name]
    review.append({"id": index, "file": item["file"], "lineAtBaseline": item["line"], "test": item["test"],
        "failureType": item["failureType"], "category": category,
        "decision": "retired_parent_aggregate" if index == 24 else "rewritten_current_contract",
        "reason": reason, "replacementTest": renamed.get(index, item["test"]),
        "currentFailure": not owning["success"], "owningFileCounts": owning["counts"],
        "validation": "category6-batch-events.jsonl; actual owning file completed in the full source suite, synthetic models unless explicitly stated"})
remaining = [{"file": e["file"], "line": e["line"], "test": e["name"], "error": e["details"]["error"]} for e in failures]
old_events = [json.loads(line) for line in (audit / "category5-batch-events.jsonl").read_text().splitlines() if line.startswith("{")]
old_counts = {Path(e["data"]["file"]).name: e["data"]["counts"]["tests"] for e in old_events
              if e["type"] == "test:summary" and "file" in e["data"]}
delta = [{"file": name, "baselineTests": old_counts.get(name, 0), "currentTests": data["counts"]["tests"]}
         for name, data in files.items() if data["counts"]["tests"] != old_counts.get(name, 0)]
report = {"baseline": baseline["current"], "current": summary, "testConcurrency": 8,
    "reviewCounts": dict(Counter(item["decision"] for item in review)),
    "categories": dict(Counter(item["category"] for item in review)), "baselineReview": review, "remaining": remaining,
    "testCountChanges": delta, "newFailures": remaining,
    "coverageBoundary": "This batch edited tests, fixtures and audit only. No production policy/default/API, cache layout or lifecycle change. Source regression is not installation, real-model query/MCP or downstream business acceptance. Prior coverage debt is not cleared by zero failures."}
(audit / "category6-batch-triage.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
for source, target in [(events_path, "category6-batch-events.jsonl"),
    (Path('/tmp/agentloop-category6-intermediate-events.jsonl'), 'category6-intermediate-events.jsonl'),
    (Path('/tmp/agentloop-category6-typecheck.log'), 'category6-typecheck.log')]:
    shutil.copy2(source, audit / target)
rows = "\n".join(f"| {item['id']} | {Path(item['file']).name}:{item['lineAtBaseline']} | {item['reason']} |" for item in review)
(audit / "category6-item-review.md").write_text("# 剩余 39 项逐项复核\n\n原始行号来自 category5 基线。38 项原子失败按当前契约重建；第 24 项仅为父级聚合。各拥有文件的最终通过计数与替代测试名见 [结构化逐项记录](category6-batch-triage.json)。\n\n| 编号 | 原始位置 | 根因、价值及处置 |\n|---:|---|---|\n" + rows + "\n")
print(json.dumps({"summary": summary, "reviewCounts": report["reviewCounts"], "testCountChanges": delta}, ensure_ascii=False))
