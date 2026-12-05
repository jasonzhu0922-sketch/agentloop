# 评估局部纠正与仅重试评估

2026-12-05。针对 Data Agent Run `32a4e3fe-6186-4e1c-9a79-c6b304a26d05` 的末端评估协议失败。交付范围为内核源码、Data Agent 调用方适配和隔离验证；未安装到现有应用、重启服务、推送或修改原 Run。

## 已确认的故障与修复边界

原 Run 在 seq 679 已生成候选答案，随后三份评估分别因未知证据引用、scope 非对象、versions 不符合数组规则被拒绝。旧纠正只传错误摘要，没有保留被拒绝评估。最终错误不能单凭日志认定“超过 20 个版本”，原字段值未被保存。

现在在 ModelStepAssessor 的输出边界保留无效评估、准确字段位置和错误详情；新增内部 `repair_assessment`，模型只能替换报错字段。Runtime 合并后重新执行完整校验。原 `submit_assessment` 保持可用，旧适配器整对象重交时也必须只改变同一字段。顶层结构尚不可定位时保留整份原输出供结构纠正。纠正输出始终是待验证模型数据，不成为事实或工具授权。

versions 的数组类型、20 项上限、证据所有权、当前产物版本、材料性声明及 criterion 判断均未放宽。新增 actualType/actualCount 等诊断，区分 null、缺失、非数组和超限，不做静默截断、补空数组或自动批准。

## 暂停与恢复契约

- 评估协议耗尽重试时，保存 `agentloop.assessmentCheckpoint/v1`：原候选、工具查询证据、消息、决策视图、Skill 版本、必要的冻结评估上下文和最新无效评估。保存使用现有 recovery Action 的持久化封套，不增加数据库表或 Run 状态枚举。
- Run 保持 `running`，同时通过新增可选 `RunRecord.assessment` 暴露 `status: incomplete`、中文标签、候选正文、checkpointId、retryable 和 retrying。没有已批准的 Step/Run Result，也没有 completed Outcome。跳过通用失败说明模型调用。
- `RunService.retryAssessment(actorUserId, runId)` 复用候选，只进入评估和既有授权历史读取；不进入执行模型循环，不调用业务查询。`resumeRecovery` 对这类暂停转入同一入口。通用 Recovery Planner 不得把这种暂停变成重新规划。
- 只有真实评估通过并经过既有准入、发布及终态检查，才能交付。合法评估拒绝会保留带说明的候选并记录失败；格式仍不合法则继续“评估未完成”。传输异常保留 checkpoint 并释放重试租约。
- 重试重新验证 owner、执行 Runtime、Plan/intent/Skill 版本、授权历史和产物身份；保留 immutable registered snapshot 与 workspace_current 的差异。变化的 workspace 身份不能沿用旧版本批准。
- 通过现有 resume_token/fence/lease 排他重试，拒绝并发、取消后和终态重试。进程恢复保留 checkpoint，安全的中断评估不再把整个 Run 终态化。
- 多 Step 情况只评估当前保存的叶子；后续执行留在独立的 recovery continuation，避免“只重试评估”隐式启动下一个业务查询。

原先已经 failed 且没有这个 checkpoint 的历史 Run 不会被自动重写为可恢复状态；本轮未修改 `32a4e3fe` 的历史记录。

## 消费方影响与适配

公共 API 为增量新增。`submit_assessment`、成功评估结构、持久化历史格式、现有 Run 状态、默认 assessmentMode、产物注册和正式交付门槛不变。Data Agent 本身继续显式使用 model 评估；本修复没有利用内核已有的 auto_approve 模式规避错误。

Data Agent 已修改：

- `/Users/zhujun/coding/data-agent/src/agent.ts`：用户/场景绑定的 retryAssessment 包装与并发预留，暂停评估不占实际执行容量，长评估不占用全局请求队列。
- `/Users/zhujun/coding/data-agent/src/server.ts`：新增经过原鉴权及场景校验的 `POST /api/runs/:id/assessment-retry`。
- `/Users/zhujun/coding/data-agent/web/app.js` 与 `web/run-presentation.js`：显示“评估未完成”、有明确未确认标签的候选正文、保留产物和“只重试评估”按钮；复制候选时保留标签；快照清理旧的 incomplete 状态。
- SSE 在评估暂停、重试开始、完成和中断时刷新同一 Run 快照；暂停期间释放租约后才刷新，避免按钮一直显示重试中。

Local Runtime、Desktop 和 Multi-Runtime 类型检查通过。Local Runtime/多 Runtime 的旧 recovery envelope 仍可读取。未针对 Desktop 和 Multi-Runtime 添加新的独立评估重试界面，也未对 report-agent/hr-agent 或线上 Redis/TiDB、打包 Desktop 运行真实模型端到端验收；这些消费路径的完整业务验收未验证。

## 验证

1. 内核相关回归 **234/234 通过**。包括字段级修复、拒绝越界修改、原评估语义保留、再次失败保持暂停、SQLite 关闭重开与恢复、跨实例排他重试、取消/终态拒绝、intent 变化拒绝、传输中断、正式 Result 发布、已注册产物读取与重试、旧适配器、历史证据和自动批准既有模式兼容。
2. 内核 build，以及 Local Runtime、Desktop、Multi-Runtime、Data Agent 的类型检查通过。Data Agent 在 `/private/tmp/assessment-consumer-20261205` 副本使用本仓库构建内核，未替换现有安装依赖。
3. Data Agent 宿主/展示/容量相关 **9/9 通过**：实际 `createDataAgent` + Skill 包 + Python 查询 worker + 原有路径/场景权限检查 + 文件读取 + 评估失败暂停 + 用户隔离 + 仅重试评估。worker 启动次数仍为 1、执行模型轮次不增加，保存的 query context 和回执仍可读。使用部署配置相同的 Python 可执行文件；没有连接业务数据库或重跑业务 SQL。
4. Data Agent HTTP/SSE/产物读取 **17/17 通过**；包含新增接口的未登录拒绝和鉴权场景路由。仅绑定隔离测试的随机 localhost 端口。
5. Chrome 页面渲染与点击检查通过：候选答案以未评估标签展示、2 行表格正常、产物显示“已保留产物（评估未完成）”、点击一次仅发送一次 assessment-retry，未发送新消息请求；通过后移除草稿状态。无页面脚本错误。
6. 实际配置的 **qwen3.8-flash** 冻结合成协议样本通过：一次 repair_assessment 把 versions:null 修成 []，保留原 criterion rationale，约 **1,241 ms**，输入 **7,872 token**、输出 **37 token**。这是合成的数值 42 协议验证，不是原 Run 的业务结果或端到端验收。
7. 扩展 Local Runtime/产物工作区测试 **12/13 通过**；保留的一项旧断言要求默认独立宿主至少调用模型 3 次。当前既有 auto_approve 默认实际为 2 次，Run 已 completed，该旧次数断言失败。该测试未被改成放宽要求来报告全通过，未据此宣称全仓测试通过。

证据位于 `packages/agentloop/verification/assessment-retry-20261205/`：相关回归日志、类型检查日志、真实模型摘要、UI 检查脚本和截图。完整原 Run 导出仅留在 `/private/tmp/assessment-32a4e3fe/`，未复制业务明细或私有 reasoning 入仓库。

## 使用边界

源码与隔离消费路径已验证。现有 Data Agent 仍需安装包含此修复的内核后重启，才能使用新增接口与界面；本轮未执行安装、生产重启或原 Run 重放。工作区还存在其他任务的未提交更改，未提交或打包混合变更为发布物。
