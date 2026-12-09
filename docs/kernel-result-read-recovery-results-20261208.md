# Result 读取恢复候选修复与接入说明（2026-12-08）

本次恢复的契约是：授权内已取得的证据仍可沿真实、可执行的入口完整读取；错误诊断实际到达下一次模型请求；可恢复错误不能永久绕过无进展识别。

源码修复、机械链路回归和候选打包已完成。**真实模型的完整证据消费验收未通过，不能据此宣布原 Run 或业务问题已修复。** 候选仅供 data-agent 独立接入验证；没有安装到消费者、重启、推送或生产发布。

## 首次失真与修复边界

原生产者已保存完整结果并给出文件 next_read。模型将文件指针用于 Runtime 包装根，这是第一次错误选择。内核随后在两个边界放大了问题：单个超大数组元素仍被建议缩小 limit；details 中的诊断被 publicErrorDetails 过滤，executeTool 的模型工具结果只剩字符串。最后 recoverableRead 在失败分类和事件观测中被全量豁免。

本次修改位于六个源码模块：

- `tools/result-tool.ts`：区分多元素累计超限、单元素超限、对象过大和缺失指针；诊断含 Result 身份、SHA、view、实际类型、尺寸、原数组索引、有限子结构与可复制调用。多元素返回可执行缩页，单元素明确缩 limit 无效。子选择按真实序列化尺寸提供内容入口，同时展示其他结构，绝不声称一个入口等于读完目标。字符串继续用字符窗口，不解析其中的 JSON，也不越权打开文件。历史视图和非零 offset 保留原指针身份。
- `tools/result-read-diagnostic.ts`：正式定义 `agentloop.resultReadDiagnostic/v1`，白名单处理新诊断及嵌套调用，去除未知私有字段、非法身份和任意文件/工具调用；整个诊断上限 20,000 字符，不能把长指针裁成另一个可执行指针。
- `runtime/agent-loop.ts`：将同一安全诊断写入持久 tool.failed 以及下一次模型工具结果；观察 recoverableRead 失败。失败指纹包含当前 owner/Run/Plan/step/依赖绑定、Result SHA、view、实际失败范围和原因；单个大元素的无效 limit 变化归为同一个缺口。混合批次获得新事实时继续，不把参数文本变化当进展。
- `runtime/execution-failure-guard.ts`：使用既有 scope、策略变化、review 与恢复预算；按读取身份区分范围和版本，初次错误保留修正机会。读取仍须执行授权和当前版本核对，不以历史隔离状态预先拒绝一个可能已变化的 Result。事件重建保留 step 归属，并复原同一失败范围的预算。这里没有新增固定最大读取次数或第二套重试机制。
- `runtime/decision-working-set.ts`：派生有限的近期负向诊断，按失败身份合并，最多 8 项且总计 12,000 字符。观察到建议目标的成功读取后标记 `correctionObserved.scope=partial_selection_only`；局部读取不代表父选择完整或业务完成。
- `runtime/recovery-transcript.ts`：重建时恢复安全诊断，兼容没有新字段的旧事件；旧事件缺少诊断时不虚构建议。

真实模型试验还暴露了相邻的通用边界：成功的 read_result 原先没有 observation identity，重复读取不进入现有重复观察反馈；该反馈还会被后续收敛提示覆盖。本次让 Result 读取接入既有 observation capture/selection 机制，以授权源和实际返回范围/值识别观察。首个重复 Runtime 窗口保留具体反馈及普通授权工具目录，再次无新增事实进入原有 review。没有把 read_result 成功、读完回执或进入 review 当作数据完整性。

未修改业务 SQL、时间范围、计划拆分、消费者 Skill、生产者导航或任何消费者 node_modules。没有固定跳过 type 字段、偏爱 text/data/rows、按业务字段解包、静默转址、截断证据或扩大读取窗口。

## 验证与已知边界

| 验证 | 结果与范围 |
| --- | --- |
| 源码契约回归 | 53/53 通过；其中新增链路测试 12 项 |
| 独立候选包契约回归 | 53/53 通过；包中全部 502 个文件与已测试 staging 逐字节一致 |
| 扩展内核边界回归 | 147 项，145 通过、2 失败；两项都在原消费者基线包上复现，见下文 |
| Prompt 代理／Local 配置重开 | 25/25 通过；含本机 HTTP 实际发送和协商 |
| 构建 | Kernel、Local Runtime、Desktop 均通过 |
| Multi Runtime 严格类型检查 | 失败，28 条诊断；与本轮首次检查的规范化诊断一致，涉及未修改的 planning/storage/工具泛型及缺少声明等代码。不能宣称整体兼容通过 |
| data-agent 对候选类型检查 | 通过；通过独立 tsconfig 的路径映射加载候选声明，未改依赖或配置 |
| data-agent 原测试 | 候选与已安装包均为 24 项、14 通过、10 失败，失败名称一致；读取／导航／查询 observation／Runtime 布局相关路径通过，既有 planning/reuse 的计划编译失败保留 |
| 原样保存证据回放 | 真实 Result 仓库 → 工具抛错 → 安全投影 → 下一次 model.complete → 字符续读 → 原文件 next_read → 两页读取 96 行；与原文件逐行相等、SHA 相等、result_facts.complete=true；无 SQL |
| 定向真实模型 | **未通过完整消费验收**；同一配置模型与保存目录/数据，采用较窄的只读任务上下文和工具集合，未重演原完整业务 Run |

两项扩展内核旧失败为：`decision-working-set.test.ts` 的 provider release capability 测试读取 undefined.phase，以及 `file-read-protocol.test.ts` 的大型 JSON projection 测试期待不存在的 /id 子调用。原基线包同时复现这两项，未顺带修理。完整 suite、HR/Report 业务流程、已打包 Desktop、线上 Multi Runtime 与所有下游应用没有业务验收。

关键新增回归穿过真实 ToolRegistry 和 runAgentLoop，而不是只调用 helper：执行错误 → 白名单投影 → model.complete 收到诊断 → 模型复制建议 → 连续精确字符读取 → 重复成功窗口反馈 → 保持授权文件入口 → 文件分页／工作集 coverage 更新；并经过两种布局、Chat Completions 与 Responses SDK/HTTP 实际发送体、事件重建、真实 compaction、ModelRecoveryPlanner 输入和 RunService review/recovery。覆盖多元素缩页、非零 offset、嵌套数组、转义键、Unicode、NULL/false/0/空串/空数组、缺失指针、权限拒绝、摘要变化、旧事件和混合批次。

## 原证据与真实模型结果

原快照仅截至 seq 1295，状态为 running：1 次 SQL、42 次 read_result 失败、47 次已完成模型请求。其 usage 明细覆盖 47/47，输入 3,555,803、输出 7,954、缓存读入 2,516,992 token。**未补取原 Run 终态，这不是完整 Run 的最终统计。**

最终候选的确定性回放使用真实持久仓库、真实工具和原文件，7 次模拟模型调用、6 次工具调用，其中 2 次错误、2 个字符窗口、2 页文件读取，精确消费 96 行；不具有真实供应商 token 和业务质量收益结论。

定向真实模型为 `DeepSeek-V4-flash-GC`（原 model key `model-3eba18f1`，128,000 输入窗口、16,384 输出预算，history-prefix-v1）。最终试验 5 次真实供应商请求、5 次工具调用（初始错误为测试启动调用），34,123 ms；输入 87,486、输出 916、缓存读入 43,008、非缓存输入 44,478 token，usage 覆盖 5/5。两个唯一回执窗口成功，随后 2 次重读；业务数据行读取 0，进入既有 review，以 STEP_NOT_COMPLETED 结束。没有重新取数或虚构完成。这里显示了错误恢复和停滞反馈确实生效，但**没有证明真实模型能够完成数据消费**。

该定向试验未加载原 Run 的完整 Skill／规划／评估上下文，使用的是相同配置的模型 complete 接口和较窄的只读链路；不能当作完整应用真实模型 A/B，也不能据此决定默认策略、宣称跨场景收益。消费者独立接入需补做完整上下文验收。早期缺失生产者历史的试验及接入 observation 前的失败样本保存在 verification 的 trials 和日志中。

原 SQL 的日期角色、日期上界及 JOIN 粒度仍需业务核对，完整读出 96 行不证明原题已正确回答。

## 提示体积与兼容契约

本次仅增加动态错误／观察信息，没有改固定系统规则、Skill 正文、Prompt 布局默认值、工具名称或输入 schema，也没有新增供应商参数。两个布局的既有 prefix 契约及真实 wire 测试均覆盖；未用相同哈希代替真实 cache hit。

原错误模型可见字符串到最终错误体的字符数：缺失 `/dataset/rows` 从 50 到 1,396；超大 `/content` 从 292 到 1,337。新增字符用于原先不可见的真实结构和修正调用。单条诊断／工作集上限分别 20,000／12,000 字符；工作集按身份合并，不追加全部失败历史。成功 Result 读取增加有界 observation 元数据；其窗口值保持原样。上述字符数不是 token 估算，更不是收益证明。

公共 read_result 工具名称、参数及成功结果主字段保持不变。新的 runtimeObservation、source.version（旧记录缺 SHA 时计算）、事件 resultReadDiagnostic 和工作集字段均为新增信息。错误依然是工具结果中的 string，其内容在有正式诊断时编码为 JSON（error + resultReadDiagnostic）；事件 error 仍是 string，旧宿主可显示，依赖错误字符串前缀的私有解析器需检查。原有 Result 引用、授权检查、文件指针命名空间和摘要校验没有放宽；无需持久表迁移。

Desktop 和 Local Runtime 经类型／构建验证；Web/代理经布局契约验证；data-agent 经原消费测试及原证据链路验证。实际线上运行版本没有通过进程检查确认，本次未动正在运行的服务。

## 候选包身份与独立接入

最终候选：`verification/result-read-recovery-20261208/zhujun-agentloop-0.1.0-result-read-recovery-7448c656fda7.tgz`。

- 包名／版本：`@zhujun/agentloop@0.1.0`。
- SHA-256：`7448c656fda74be9a8b941f66fb0d0e34eda7655c64bc3744e3ef1359bdf23d7`。
- 基线：`zhujun-agentloop-0.1.0-local-4248f8f8717f.tgz`，SHA-256 `4248f8f8717fa35ee2ce7177efb74815f8529d795ebebbcbdef83a50d4d5881c`。
- 分支／HEAD：`main`／`272e610141fd58f7bd00b16df3d445e2ac3bc75b`；工作区大量无关改动原样保留。
- 基线归属：消费者已安装包全部文件与基线 archive 一致；修改前完整 dist 与基线逐字节一致。候选保留基线 package.json、README、资源及其他模块，仅改 manifest 列出的 9 个编译文件（含 2 个新文件）。交付时再次核对消费者安装包仍为原基线。
- `task-only-source.patch` 仅包含本次源码、测试和 suite 注册增量，可区分已有未提交工作；没有提交或推送。

以下命令供 data-agent 独立接入方执行，本轮**没有执行安装或重启**。先保留当前 package.json、锁文件及旧 tgz；不要手改 node_modules，也不要运行会重新打入整个脏工作区的 update:agentloop 脚本来代替本候选。

```sh
cd /Users/zhujun/coding/data-agent
cp /Users/zhujun/coding/agentloop/docs/verification/result-read-recovery-20261208/zhujun-agentloop-0.1.0-result-read-recovery-7448c656fda7.tgz ./vendor/
shasum -a 256 ./vendor/zhujun-agentloop-0.1.0-result-read-recovery-7448c656fda7.tgz
# 必须等于 7448c656fda74be9a8b941f66fb0d0e34eda7655c64bc3744e3ef1359bdf23d7
npm install --save-exact ./vendor/zhujun-agentloop-0.1.0-result-read-recovery-7448c656fda7.tgz
npm run typecheck
node --env-file-if-exists=.env --test tests/json-file-read.test.ts tests/query-result-navigation.test.ts tests/query-observation-integration.test.ts tests/runtime-prompt-layout.test.ts
```

安装更新依赖声明、锁文件和安装包；现有进程须按消费者既有运维方式重启才能加载新包。先在独立验证实例使用相同模型、原 Skill／运行配置、授权目录和已保存证据，从原 Result 或正式授权依赖恢复读取，核对两页 96 行及完整性；不得通过重新 SQL 取数掩盖读取问题。再验证原题业务口径、结果正确性与工具/模型轮次、重复读取、耗时和 input/output/cache usage 明细。真实模型消费和业务验收通过前，不把此候选当作正式发布版本。

回滚依赖时使用原基线 tgz 的正常 npm install 流程，并按运维流程重启；无需改写历史 Run、Result 或文件。新旧事件可混合读取；旧事件没有诊断时保持缺失，不补造建议。

## 复核材料

同目录 `verification/result-read-recovery-20261208/` 包含：

- `candidate-manifest.json`、`package-integrity-verification.json`、`verification-summary.json`：包身份、逐文件差异、状态及验证摘要。
- `contracts-final.log`、`candidate-contracts-final.log`、`compatibility-final.log`、`baseline-compatibility-failures.log`、`host-contracts.log`：最终契约、扩展回归与旧失败对照。
- `data-agent-candidate-final.log`、`data-agent-baseline-tests.log`、`data-agent-typecheck-final.log`、各 build log：消费方验证边界。
- `original-evidence-replay-final.json`、`original-evidence-live.json`、`live-model-final.log`：精确回放成功及真实模型未通过样本。
- `package-test-loader.mjs`、`replay-saved-evidence.mjs`、`task-only-source.patch`：可复验入口及本次源代码增量。回放会通过真实 reader 在原 workspace 的 .agentloop 中记录标准文件 revision；源 JSON 和 SQL 不改动。

状态：已实现、已测试、已打包；消费者未安装、未重启、未发布；原题业务与用户验收未通过。
