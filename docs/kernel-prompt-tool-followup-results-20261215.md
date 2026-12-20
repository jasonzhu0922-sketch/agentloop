# 上下文精简后续：交付阻断修复、阶段规则归位与观测

日期：2026-12-15。状态：已完成本轮源码与候选验证；**未安装、重启或发布，应用业务验收仍未完成**。

本轮接续[首批记录](kernel-prompt-tool-optimization-results-20261215.md)和[分阶段方案](kernel-prompt-tool-optimization-plan-20261215.md)。保留首批失败 Run，不重标、不重放它们。

## 本轮交付

1. 修复 JSON 文件任务的首次能力分类缺口，并复验正式文件交付。
2. 修复目标式 Recovery 绕过既有标准投影的问题。
3. 将解析器时间/记忆字段规则归位到 typed schema；保留必要语义、授权和作用域。
4. 为既有缓存统计 CLI 增加显式可选的阶段上下文报告，复用现有记录和身份。
5. 生成新的隔离候选包，完成源代码、发送边界、实模与消费方回归检查。

本轮独立差异见 [source-changes.patch](../verification/prompt-tool-followup-20261215/source-changes.patch)，包含 11 个源码、脚本和测试文件。已只读验证该补丁可反向应用；不得重置整个工作区。源码/包哈希见 [final-manifest.json](../verification/prompt-tool-followup-20261215/final-manifest.json)。

## 交付与恢复的首次失真边界

### 文件分类

首批失败样本中，resolver 将 `result.json` 声明为 `kind=document`，且没有保留具体 `format`。这个声明进入正式目标后，执行器正确写出的 JSON 与正式目标冲突。`file format does not match admitted target` 是正确拒绝；反复换 artifactRef 无法修复目标分类。

修复位置为 `conversation-task-intent.ts` 的字段说明：明确语义文件族中 code 覆盖源码、配置和结构化数据（包括 JSON）；用户明确格式或文件名后缀时保留具体 format。没有自动改写用户意图、扫描文件名补目标，亦没有让 document 接受 JSON。回归仍要求 document/json 被拒绝、code/json 接受 JSON 且拒绝 TXT。

### Recovery 标准

legacy recovery 已使用 `recoveryPlanProjection`，目标式 replan 分支却直接提供旧 Step 的完整 successCriteria，混入 Runtime 派生的 `delivery_target:*`。模型据此提交新 Plan 时触发正确拒绝。

目标式分支现在复用相同投影：模型可提交的标准与只读 `runtimeDerivedSuccessCriteria` 分开，basis 中由 Runtime 绑定的字段仍由 Runtime 恢复。新计划工具的 successCriteria 字段说明明确其职责。原 Plan、原 basis、已完成/退役事实和 Result lineage 均不改变。

新增回归在上轮编译包中复现目标式分支错误，在修复后通过；legacy 分支仍通过。真实模型探针一次提出新的工作图，模型提交的标准只有 `difference`，Admission 恰好生成一个 `delivery_target:answer`，历史 Plan 未变化。这个探针覆盖模型 Recovery→解析→Admission，**不等于完整故障业务恢复验收**。

证据：[旧包复现](../verification/prompt-tool-followup-20261215/baseline-recovery-regression.log)、[回归](../verification/prompt-tool-followup-20261215/recovery-tests.log)、[真实模型探针](../verification/prompt-tool-followup-20261215/recovery-live.json)。

## 时间和记忆规则归位

新增 `conversation-memory-intent.ts` 作为解析控制字段的类型化生产源。System 保留显式持久意图、用户原文、主体、条件、引用/附件非权威及 proposal 非保存凭据等语义；canonicalKey/subtype、value、用途、有效期和适用范围的字段用法放到对应 schema。

时间规则复用既有 `TEMPORAL_SCOPE_SPEC_SCHEMA`，把单位、秒偏移、显式边界等教程归位，System 保留 Runtime 时钟权威、原文相对时间、Result 时段继承、领域定义和当前局部周期的含义。字段、枚举、必填项、旧别名、默认值和解析算法未改；没有新增正文释放。

首次精简试验出现适用范围问题：一个记忆提案只在 contentMarkdown 写条件，另一个补造了结构化 context 键。该试验未纳入验收；[原始记录和适用性复核](../verification/prompt-tool-followup-20261215/phase4-initial/)保留。随后补回：条件必须进入 applicability.conditions/exclusions，正文不替代正式适用范围；用户提到的话题不自动成为结构化上下文键。

固定时钟 `2026-12-15T10:00:00Z`、Asia/Shanghai 的实模结果：

| 场景 | 实际边界和结果 |
| --- | --- |
| 固定 2025 年 3 月 | 最终聚焦配对中，两组均 3/3 得到正确起止；候选 3/3 一次解析，基线一次需要修正 |
| 今年截至目前 | 初次配对两组均 2/2 得到从当地年初至固定 reference instant 的正确区间 |
| 条件记忆 | 补回规则后候选 3/3 保留条件与排除、不补造 context，也未给记忆请求添加任务时间过滤；一次需要字段修正 |
| 一次性简短风格 | 初次候选 2/2 为 memoryAction=none；这些是解析验证，不是实际用户记忆保存验收 |

聚焦配对两组各 6 个样本、各 7 次解析调用；案例级修正分布不同。**尚不能宣称每个案例都首次正确或全量质量已验收。** 条件记忆和临时时间没有接入真实用户记忆插件，也没有修改用户实际偏好。

证据：[初次配对](../verification/prompt-tool-followup-20261215/paired-time-memory.json)、[补正后的聚焦配对](../verification/prompt-tool-followup-20261215/paired-time-memory-focused.json)。

## 实际发送边界与开销

通过 Chat Completions / Responses 两种 SDK 和 legacy / stable-prefix / history-prefix 三种布局，在 transport 边界拦截隔离合成请求。完整 schema 结构在忽略说明注释后保持一致；比较保留名为 description 的真实输入字段及 const/enum 原值。消息角色保持一致；拦截不是供应商接收或业务接受证明。

| 比较范围 | 每个受控解析请求的总字符变化 | 工具部分变化 |
| --- | ---: | ---: |
| 时间/记忆整理，相对已修复交付的中间版本 | -769 | +2,787 |
| 本轮全部改动，相对首批最终候选 | -324 | +3,232 |

两协议三布局结果一致。最初缺规则的试验曾减少 1,325 字符，补回必要规则后缩短变小；只交付最终数字。这里是实际编码请求的字符数，不是 Token、延迟或现金节省。schema 补足增加开销，不能只报告 System 变短。

证据：[resolver-wire.json](../verification/prompt-tool-followup-20261215/resolver-wire.json)。未改变排序、strict、toolChoice、默认布局、供应商参数或执行器边界。

## 阶段观测

既有命令默认输出不变，增加显式选项：

```bash
node packages/agentloop/scripts/summarize-prefix-cache.mjs events.json --context-composition
```

它消费已有 `contextComposition`、runId/requestId 和事件，报告 System、工具、Runtime、原生消息等组件的 first/max/last 字符数。诊断子项不重复加到总量，resident-read 快照不当作新读操作。零值与未观测分开；缺失或重复身份不补造收发配对，不从响应成功推断正式提交。默认缓存汇总及其字段保持原样，供应商缓存覆盖仍遵守既有 reported/unknown 判定。

五组隔离 Run 的脱正文元数据与报告见 [telemetry](../verification/prompt-tool-followup-20261215/telemetry/)。最终完整样本中，7/7 模型请求有组成记录；只有 resolver 有可直接配对的 requestId，其他阶段保持配对未知。执行 Runtime 内容从 37,796 增至 54,778 字符，属于该样本的当前上下文增长观测，不能据此判断其可释放。没有 CPU/存储、精确来源范围或生产长期数据时仍记录未知。

本轮没有新增 Run/attempt/checkpoint 身份、事实仓库、模型维护轮次或正文释放策略；工具不会输出 Prompt、工具正文、凭据或私有推理。新增 3 项统计测试覆盖零/未知、重复/跨作用域身份和原 CLI 输出兼容。

## 完整实模和消费方验证

相同 JSON 用户请求、现有模型配置 deepseek-v4-flash（实际模型 deepseek-v4.1-flash），所有数据均为隔离合成数据。新 Run 使用 planDraft/v2、result-context-v1；模型调用预算上限为 20。

| 编译样本 | 结果 | 调用 / 拒绝 |
| --- | --- | --- |
| 上轮包的新对照样本 | completed；目标 code/json，精确读回唯一文件 | 8 / 0 |
| 本轮交付修复候选 1 | completed；目标 code/json，独立 Assessment 通过 | 7 / 0 |
| 本轮交付修复候选 2 | completed；目标 code/json，独立 Assessment 通过 | 7 / 0 |
| 最终阶段 4 候选 | completed；目标 code/json，登记并读回 88 字节 JSON，0/false/null 原样 | 7 / 0 |

首批 57 调用/42 拒绝的失败仍保留。新的基线也成功，说明模型存在选择波动；上述少量样本不支持总体成功率或普遍提速结论。详见 [各 Run summary](../verification/prompt-tool-followup-20261215/)。最终编译代码身份与已测版本核对一致。

| 检查 | 结果 | 边界 |
| --- | --- | --- |
| 最终上下文、交付、Recovery、两种前缀及统计 | 169/169 | 包括 SDK/transport、独立调用、旧修订路径、唯一派生检查 |
| 最终时间与记忆集合 | 73/73 | 包括固定/相对/滚动/待发现时段及持久意图 |
| JSON 物理格式回归 | 1/1 | 严格拒绝不兼容分类和错误后缀 |
| 最终历史会话绑定与澄清集合 | 40/42 | 两项 unresolved history 的既有失败保留；不宣称历史兼容全量通过 |
| 内核、Local、Desktop、data-agent、Multi/report 产品源码类型检查 | 通过 | 明确引用候选声明；Multi 全量含测试的混合新旧包导入问题不因此视为通过 |
| Local/Desktop/Multi 代理与 XLSX 上传，实际加载候选 | 71/72 | 同样的既有 Desktop/Multi 呈现快照差异；未修改 UI |
| data-agent 实际加载候选 | 24/27 | 同样的 Python 缺 openpyxl / worker 停止；未改变解释器、环境或 transport |

两项历史 Memory 测试另作了**夹具迁移**：期望独立拒绝的测试显式选择 assessmentMode=model；确认事实的 fake model 按当前 ID-free 评估协议返回判断。两者使用 v2，原业务断言保留。没有为通过测试改变默认自动批准策略，也没有把这两项记为修复了 Runtime 业务缺陷。修改前 71/73 的基线记录保留。

证据：[checks.json](../verification/prompt-tool-followup-20261215/checks.json)、[夹具迁移](../verification/prompt-tool-followup-20261215/memory-fixture-migration-tests.log)。类型检查、模拟消费和合成实模不等于真实业务验收。

## 交付与后续边界

候选：[zhujun-agentloop-0.1.0.tgz](../verification/prompt-tool-followup-20261215/candidate-phase4/zhujun-agentloop-0.1.0.tgz)。SHA-256：`36d6b0e8af5088b5a7f6c42322d9edb477cdf25afe4b0435a8206c9fd18e9499`。同版本号不能区分候选，需以 manifest/hash 为准。

未修改已安装 dist、node_modules、服务配置、模型凭据、生产数据或历史 Run；未提交、安装、重启或发布。回退先核对 manifest 的 after 哈希，再只撤销本轮 patch，不覆盖其他工作。

本轮没有继续删减缺乏质量证据的 Planner/执行/Assessment/Recovery 必要规则。宿主图表协议保留；未发现已接入的具体 GUI driver，不能编造坐标或组合键约定。Skill/MCP 未声明摘要时继续完整说明。

后续仍需：解决历史会话澄清的两项基线失败、消费环境和呈现快照基线失败，验证真实 Desktop 多轮/HIL/预览下载、data-agent 查询、report/HR 源数据业务、历史 v1 Run 在部署宿主中的恢复和撤权/在途 Run；补齐生产长期范围覆盖、读回、CPU/存储与原始 usage 覆盖。交付阻断在新合成 Run 中已解除，**这些边界未完成前不宣称全部方案或业务发布验收通过**。
