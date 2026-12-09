# Run 615c78bc 修复与验证记录

日期：2026-12-09，Asia/Shanghai。对应诊断见 [工具错误诊断](run-615c78bc-tool-error-diagnosis-20261209.md)。修复顺序为 Skill 自包含契约、命令路径误判、失败恢复。工作区原有未提交改动保留；本次未提交、发布、重启服务或修改原始上传文件。

## 1. Skill 自包含契约

`packages/agentloop-skills/skills/build-dashboard/SKILL.md` 明确：最终 HTML 必须在禁网浏览器中打开，数据、脚本、样式、字体和图像均嵌入文件；CDN 页面不满足自包含。简单图表可用原生 SVG/Canvas；采用 Chart.js 时使用包内固定版本，移除必须联网加载 Chart.js 的矛盾要求。

新增 `assets/chart-4.5.1.umd.min.js`、MIT 许可证与来源信息，以及 `scripts/build_offline.py`。模型只生成小型草稿和明确的库占位符，由脚本检查固定库 SHA-256、嵌入实际库与版权声明、去掉 source map 引用。无需把 208 KB 库源码放进模型工具参数。脚本拒绝可识别的外部 HTML/CSS 资源；失败不覆盖已有输出。

脚本不是任意 JavaScript 的网络行为证明器。因此 Skill 同时要求在新浏览器上下文中禁网打开最终文件，验证绘图、筛选、缩放、控制台及网络请求。上传资料须核对实际正文，不能根据文件名编造主题。

实际消费路径已验证：`SkillService` 发现源目录 → 建立只读内容寻址包 → `ComputerExecutor` 从 `@skills/build-dashboard` 运行包内脚本 → 通过 `@workspace` 绑定写出最终 HTML → 再次检查包完整性。刷新不会改写已有快照。最终源包哈希为 `70a782b8e6c8a64525d53a263a84bb113e8aece34ca3c8cb5c7db11bec8a1376`。

`npm pack --dry-run` 确认发布清单包含 Skill 正文、声明、组装脚本、实际库及许可证。历史 Run 的 Skill 快照没有原地替换；当前宿主须刷新目录/重新绑定新版 Skill 才能消费新契约。

## 2. 命令路径误判

`computer-executor.ts` 对 Node 的 `-e`、`--eval`、`-p`、`--print` 内联源码采用 Acorn 8.15.0 词法分析，注释和正则表达式不作为路径候选；解码后的字符串、模板片段及插值内字符串继续接受路径检查。普通 argv、其他解释器保持原检查，无法分词时保守检查原文；遵守 `--` 和脚本/内联源码后的参数边界，防止把普通参数误当代码而绕过检查。库只用于通用语法边界，没有加入 Chart.js 或页面主题判断。

本 Run 第 12 轮原始参数已通过新预检，未执行其代码，也不代表那段修复代码本身正确。回归同时证明工作区外绝对路径、转义路径、模板插值、普通参数路径、相对越界及符号链接越界仍被拒绝。路径预检不替代宿主隔离，也不承诺识别任意程序动态拼接的文件访问。

## 3. 失败恢复

新增 `ExecutionFailureClass = input_rejected`，将 prepare 阶段拒绝纳入现有共享修复预算，记录 `failurePhase=prepare`、`invocationStatus=rejected`、`operationStatus=unknown`。原 `classifyExecutionFailure` 继续区分参数拒绝和实际执行失败，不把未启动的命令说成已经执行。

连续参数拒绝按结构化诊断的字段、类型及允许结构识别。更改无关脚本正文不能绕开同一输入错误；第一次仍有纠正机会，同一字段错误连续两轮未修复则收敛。没有结构化诊断时保留原精确参数判断。混合参数拒绝、预检失败和非零退出共用既有六次预算，不因换工具参数形状重新开始。

连续拒绝进入 canonical Recovery 前，先通过正式 review/GoalGap 流程持久化失败边界，避免无开放 Gap 时出现 CONFLICT。保留此前提交的 Result、错误字段和调用顺序；重建预算只读取事件，不重放副作用。旧事件缺少新增字段时仍按原执行失败语义恢复。

## 4. 兼容边界

| 边界 | 影响与兼容措施 |
| --- | --- |
| 工具公共协议 | 工具名称、command/args/cwd、patch/write 输入输出不变；未把 args 字符串自动转数组或切换工具名 |
| 类型与事件 | failureClass 增加 input_rejected；failure 事件增加阶段/调用/操作状态；已检查内核与仓库消费方，无遗漏的穷举分支；外部严格枚举消费者仍须接受新值 |
| 持久化与恢复 | 无数据库迁移；新读者兼容旧事件；旧版本内核不理解新类，回退到旧版本不能保证保留新增参数拒绝预算 |
| Skill 生命周期 | 正文/资源更新产生新包身份；旧快照保留。没有冻结旧 Skill 来维持缓存，也没有改变默认 Prompt 布局 |
| Prompt | 修复提示明确未执行的效果与当前 schema；布局与两协议编码不变；实际请求体、Skill 更新/撤权、代理兼容回归通过 |
| 下游应用 | Desktop 构建、Local Runtime 类型检查通过；Data Agent 在隔离源码副本覆盖为本次构建内核验证，未替换用户应用已安装的 vendor 包 |

## 5. 验证结果

| 验证 | 结果 | 证据日志 |
| --- | --- | --- |
| 路径、共享预算、真实命令失败、Skill 快照消费 | 25/25 通过 | `/tmp/agentloop-tool-repair-tests.log` |
| 最终离线组装与 Chrome 禁网绘图/筛选；快照消费 | 3/3 通过，无 HTTP 请求和脚本错误 | `/tmp/agentloop-dashboard-final-tests.log` |
| 正式 GoalGap/Recovery 定向测试 | 2/2 通过 | `/tmp/agentloop-prepare-recovery-focused.log` |
| Prompt、实际 SDK 请求体、代理和设置重开 | 62/62 通过 | `/tmp/agentloop-tool-repair-prefix-final.log` |
| Data Agent 命令隔离与应用规划/恢复 | 12/12 通过，含真实 DataAgent 受控模型分析链路 | `/tmp/agentloop-data-agent-consumer-tests.log` |
| Data Agent 类型检查 | 通过；隔离副本指向本次内核 dist | `/tmp/agentloop-data-agent-consumer-typecheck.log` |
| 内核、Skill 包、Desktop 构建；Local Runtime 类型检查 | 通过 | `/tmp/agentloop-tool-repair-build.log`、`/tmp/agentloop-skills-repair-build.log`、`/tmp/agentloop-desktop-repair-build.log`、`/tmp/agentloop-local-repair-typecheck.log` |
| 扩大内核回归 | 249 项，224 通过、25 失败；隔离修复前基线 223 通过、26 失败；无新增失败，正式 prepare Recovery 一项转为通过 | `/tmp/agentloop-boundary-final2.log`、`/tmp/agentloop-boundary-baseline.log` |
| Skill 发现扩展回归 | 17 项，12 通过、5 失败；隔离修复前同样五项失败 | `/tmp/agentloop-skill-discovery-repair-tests.log`、`/tmp/agentloop-skill-discovery-baseline-tests.log` |
| Local/Desktop/平台消费方扩展回归（含上述 62 项） | 82 项，81 通过、1 失败；唯一失败的旧测试假设至少三次模型调用，隔离修复前同样失败 | `/tmp/agentloop-repair-consumer-tests.log`、`/tmp/agentloop-local-baseline-test.log` |
| Multi Runtime 类型检查 | 28 条错误均在修复前隔离基线复现；基线另有一条复制环境导致的类型双重身份错误。类型检查未通过 | `/tmp/agentloop-multi-repair-typecheck.log`、`/tmp/agentloop-multi-baseline2-typecheck.log` |

隔离基线位于 `/tmp/agentloop-615c78bc-baseline`，保留此次开始前工作区已有改动，只回退本次修复。Data Agent 副本位于 `/tmp/agentloop-615c78bc-data-agent-consumer`。最初系统 Python 缺少 pymysql；改用应用 `.env` 指定的 Python 3.12.8 后十二项全过，没有修改应用源码或安装额外依赖。临时诊断代码已还原。

## 6. 尚未验证与交付状态

- 当前服务没有重启，也没有完成 `general-01` 的新版 Skill 刷新/新绑定；不能宣称当前运行进程已采用修复。
- 没有以 qwen3.8-flash 发起新的真实模型 Run，因此不能声称原 75% 错误率已降到某数值。现有证据证明所复现的契约修复与受控消费路径。
- 原上传正文与游戏文件名不符的问题仍需正确资料；工具链修复不能补齐缺失的业务事实。
- 新增两项内核消费测试已纳入常规 kernel 测试入口。已有广泛回归失败与 Multi Runtime 类型错误未在本次范围内扩展修复，完整工作区不宣称全绿。
