# 目标评估统一路径

2026-12-09。已删除旧回执形状评估与 enableGoalEvaluationContract/AGENTLOOP_GOAL_EVALUATION_CONTRACT_ENABLED 开关。新 Run 固定 goalEvaluationContract/v1，每个准入 leaf 编译契约；model/注入/rule assessor 的物理事实判定共用契约。auto_approve/model 独立部署策略保留。

用户明确无需迁移已有 Run：历史数据继续只读，不修改其版本；缺契约历史 Run 明确要求新建，不回退旧 evaluator。CanonicalRunStateRepository 和 PlanRepository 没有新增迁移路径。

直接原因是旧 assessor 的 schema 白名单漏识别内核自身的 artifactRegistration/v1，导致已登记、目标/SHA/bytes 均匹配的文件仍被机械拒绝。现在复用 evaluation-contract 的精确版本及已登记快照匹配；注册不替代业务语义评估。内置 kernel.file 只声明已有物理事实，显式格式/渲染检查仍要求可用校验能力，不发明业务规则。

Local 工厂、Multi Runtime Host 和部署模板同步移除开关。消费方类型检查通过；Local 配置/重开 18/18、前缀和工具输出协议 47/47。内核评估专项 125/125，独立用户/数值边界 4/4。完整 unit 656 项、639 通过、17 失败，17 个均在修改前源码复现；不能宣称全内核通过。

data-agent 以原精确包为底，只替换本次已验证的评估文件和必要入口，排除了脏工作区其他手柄/handoff 改动。最终包为 zhujun-agentloop-0.1.0-unified-assessment-96b6285bb27b.tgz，已安装且 504 个文件与归档逐项一致。应用全套 255/255。原 record_counts 回执实际存在但 MCP 能力目录漏声明的独立接线也已修正，没有修改语义、SQL 口径或默认模型。

完整真实默认模型+Skill+规划+model assessment 文件题，修正后 56c58b5b 和最终包 1ee381d5 两次交付通过。最终 Run 70.642 秒、16 次模型请求、1 次 SQL、无执行拒绝；300 行 XLSX 逐行逐列与原保存结果相同，登记归档长度/SHA/字节一致，终局附件引用正确版本。仍有两次不同版本导出/登记，不是已验证的稳定性能收益。

首个新内核样本 161a1608 因 MCP count producer 不匹配重复计算失败，保留；旧协议三次登记评估失败样本同样保留。原失败 Run 未迁移。2026-12-09 07:43（Asia/Shanghai）确认 data-agent 无活动 Run 后正常重启本机 8810，未改默认模型/assessmentMode/MCP 输出试验开关。未提交、推送或远程发布。

完整交付记录及所有原始证据在 `/Users/zhujun/coding/data-agent/docs/unified-goal-assessment-results-20261209.md`、`/Users/zhujun/coding/data-agent/outputs/unified-assessment-20261209/`。该边界区分源码、精确消费安装、本机生效、隔离真实业务验证与未验证的其他应用业务。
