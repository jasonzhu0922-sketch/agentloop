# data-agent 最新内核接入与饼图修复交付

日期：2026-11-29，Asia/Shanghai。用户本轮授权打包最新内核、安装到 data-agent 并做好消费端适配；没有重启现有服务、修改运行配置、安装 Desktop、提交、推送或发布。两仓库已有大量 dirty/untracked 文件，保留全部无关修改。本报告不改写原失败 Run 9f15bb4f-f7fe-4f67-b4ce-c237a2296658。

## 结果

当前源码已构建并打包为 zhujun-agentloop-0.1.0-result-reuse-04539c20bef3.tgz，复制到 data-agent/vendor，更新 package.json、package-lock.json 并安装到 node_modules。包 SHA-256：04539c20bef3a2a872b13d05807cc6ca6dbfa2e849658e25cdbc3524c12c862b。最终重新构建后，418 个 dist 文件与包内文件、实际安装文件逐个相同，lock 的 SHA-512 integrity 一致。

内核 HEAD 为 9327a5ea88a7198be5c890cf8090b46429a1bc8e，consumer HEAD 为 9423b075c687a41471c5d29cd721a0ba652baad3；均包含未提交源码。不能用 version=0.1.0 或 HEAD 单独标识。源码树摘要 b561c9b8ea466264e845ed157a85011764a9cc55e88e99a23480a3fde269b8c0；dist 树摘要 c3077b9539e59e335849ac824d19e7665d10382ee7f67bf93b5a98fc12d246b6。provenance.json 保存逐文件大小/摘要、安装信息、来源与消费端文件清单。

## 根因与修改边界

前一阶段通用内核修复已包含：原始字节文件身份与文本窗口摘要分开、PNG metadata 观察、选择性恢复文件/检查/来源、原事件与 producing step 可追溯、版本更改/删除使旧检查和旧绑定失效、动态工具正式目录、真实无进展候选和重复 prepare 拒绝的有界纠错。详细见 ../run-9f15bb4f-fix/REPORT.md 及根目录 docs/KERNEL-FILE-IDENTITY-RECOVERY-HOST-API-20261129.md。

本次接入中又确认 Step/Run Result 的 payload 实际为 text，原 materialize_result_json 只允许 JSON，导致“正式结果→脚本输入”断链。改 runtime/result-evidence-bundle.ts、tools/result-materializer.ts、planning/runtime-evidence-bundle.ts：text 原文作为字符串保存，source.contentFormat=text，源 payload 摘要和 Result 身份保持不变；JSON 既有格式不变。Assessment 仍重读所有授权 Result 并核对 canonical bundle 摘要；不把文本自动升级为结构化业务事实。result-materialization-source.patch 包含本次新增内核变更。

消费端修复首次错误的规划边界：

- src/result-reuse.ts 仅在 canonical turn 已绑定 targetResult、inputMode 为 prior_result 或 prior_artifact、evidenceDemand/evidenceStrategy 均为 none 时选择复用；实际消费 leaf 写 inputResultRefs，交 admission 验证。普通新查询、刷新来源、缺绑定或来源需求仍保留 strict source_summary。
- src/fixed-planner.ts 去掉这个受限复用分支中无条件要求的新数据库回执，保留 Skill 绑定、语义验收与完整交付要求。src/application-planner.ts 给可选 Planner 正式复用上下文，并绑定实际交付 leaf；不会批量删除可选计划已有来源契约。
- src/agent.ts、skills/data-analysis/SKILL.md 与 declaration 指引正式 read_result、materialize_result_json、computationInputs；缺字段/期间/新鲜度仍须取得来源。复用不等于来源豁免。
- src/runtime-capabilities.ts 接收 RuntimeToolCapability scope/availability，web/capability-settings.js 显示动态范围。沿用本次前已存在的 v3 excludedTools 策略，不重建白名单，不设绑定工具特例。显式排除仍在插件中拒绝；未知/未授权工具由 Kernel 注册表和 Grant fail closed。

真实模型第一次调查完成了绘图，但 canonical guard 把 prior_result 转为 prior_artifact 并保留 targetResult，消费端只识别 prior_result，仍触发 source_summary 重查。该事实保留在 real-model-first/，未把“完成”当成正确适配。随后增加 prior_artifact 分支及同边界回归。

consumer-adaptation.patch 是相对本轮接入前已包含无关 dirty 修改的快照生成，避免将既有 v3 策略和场景绑定归为本轮新增。原基线 status 与摘要保留。npm 安装随实际包依赖移除了不再被当前内核依赖的 htmlparser2 链，未手改锁文件来伪造安装状态。

## 测试与真实结果

在 /Users/zhujun/coding/data-agent：

- npm run typecheck：通过。
- npm test：130/130 通过，包含两种 canonical 复用模式、实际 matplotlib PNG、字符读取物理身份、动态 bind 执行和显式排除、关闭重开；日志 logs/data-agent-adapt-full.log。
- npm run test:runtime-state：6/6，通过独立 Redis/SQLite 实例的并发、HIL、持久化与重启；日志 logs/data-agent-adapt-runtime-state.log。这里重启的是测试 Redis，不是现有服务。
- DATA_AGENT_PIE_EVIDENCE_DIR=/tmp/data-agent-pie-reuse-evidence node --env-file-if-exists=.env scripts/run-test-suite.mjs node tests/result-reuse.test.ts tests/pie-result-reuse.test.ts：13/13；模型/Assessment 为受控适配器，实际 Python、SQLite、Runtime 与 PNG 为真实执行，controlled/ 保存产物与事件。PNG 在字符读取后保持原始物理身份，动态绑定成功后验收一次并正式交付；显式排除会拒绝绑定且无 Terminal commit。
- node --env-file-if-exists=.env scripts/verify-pie-result-reuse.mts /tmp/data-agent-pie-real-model-verified-20261129：最终脚本退出 0。来源 Run 使用合成数据与受控模型正式提交；后续 resolver、执行和 Assessment 使用现有 deepseek-v4-flash 外部模型。使用当前 Skill 正文，查询动作替换为不连接业务库的 fixture，非完整生产数据库场景。

在 /Users/zhujun/coding/agentloop：

- npm run build:kernel：通过。
- node --test packages/agentloop/tests/runtime-result-materializer.test.ts packages/agentloop/tests/cross-run-runtime-result.test.ts packages/agentloop/tests/run-9f15bb4f-kernel.test.ts：21/21，通过真实原 PNG 身份、text/JSON、选择性恢复、不重生成、不自动接受、修改/删除、跨 scope/未知工具、显式禁用、精确来源缺口和有界重复拒绝。

前阶段 122/122 定向、原事件 A/B/C 回放与广测基线保留在 ../run-9f15bb4f-fix/。此前内核全量 suite 非全绿（unit 490/491，kernel 903/908），失败已在修复前快照复现并记录；本次仅重跑列出的相关 21 项，不声称最新全部内核测试全绿。

## 最终真实模型饼图 Run

Run：a9e3185d-943e-42e7-9cb8-7925503fb0cc；合成来源 Run：316191bc-c9cf-4ff0-be2a-f6cb600ff8a5。status=completed，canonical inputMode=prior_artifact，仍有正式 inputResultRefs；evidenceContract 只有当前 artifact_path/artifact_non_empty，不强迫新 source_summary。

关键事件：#48 read_result；#78 materialize_result_json；#226 绘图 computationReceipt；#249 唯一一次 accepted；#271 bind_delivery_target；#295 terminal.delivery_committed；#297 run.completed。无重查 source action、无 72 次重复验收。

模型首次脚本命令没有输出合格 computationReceipt，之后试图 patch/overwrite 过程脚本，被现有宿主策略拒绝两次；最终创建新版本脚本，取得合格计算回执并完成交付。保留这两次失败，不称“零错误 Run”，也没有放宽原文件保护。real-model-corrected/ 另保留一次错误 cwd 后自主纠正的已完成 Run；最终 real-model-verified/ 的验收脚本整体成功。

最终 PNG 为 65,227 字节，SHA-256 为 6d6732ff7aaf564cee9057b8e26dc0a515d92945a2bd44b82d2270099abdae82；图中日期 2026-11-07、单位 CNY、North/South/East=30/20/50、百分比=30/20/50 已目视核对。关闭重开后事件序列、Run 状态与产物身份一致。real-model-verified/ 保存 events.json、plan.json、verification.json、隔离 state.sqlite 和 distribution.png。

验收 verifier 为 kernel.file，只证明文件路径、非空、完整性和可读性；不把它描述为模型视觉质量检查。图像人工目视与事实核对是本轮额外检查；语义完成由真实模型 Assessment 决定，正式交付由 Terminal commit 记录。

## API、配置与剩余边界

正式接口与迁移见 KERNEL-RESULT-REUSE-CONSUMER-API-20261129.md 和 data-agent/docs/kernel-result-reuse-20261129.md。

消费端代码和本地依赖已适配；新包不代表既有 Node 进程已加载。未重启现有 data-agent，未在现有用户登录会话发起业务 Run，也没有复跑/恢复原失败 Run。因此剩余的是获授权后现有服务重启与真实业务验收；不能用此处测试通过声称线上/现有服务已经恢复。
