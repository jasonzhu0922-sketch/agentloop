# 退役旧产物策略入口并迁移测试（2026-11-28）

## 范围与结果

删除无生产调用、未从公开 index 导出的 `artifactStepToolProgressPolicy`。6 个测试文件中的 40 个文件产物调用改为显式 ArtifactTarget；另 1 个不生产文件的来源回执用例直接使用通用 runtimeStepToolProgressPolicy，保留原 scope/候选语义。

测试专用 artifactProgressPolicyForTest 必须接收非空目标数组，没有 kind/format 默认推断，不支持无目标文件契约。生产 Runtime 仍使用 buildStepToolProgressPolicy，从已准入 Step 取得目标和证据生产者。没有删除正式宿主仍使用的单值提示字段，也没有放宽授权、验收或终态提交。

## 迁移细节

- 文件 fixture 明确声明语义 kind、需要的具体 format 和目标数量，保留目标家族（例如 DOC/DOCX）本来允许的格式范围。
- 原文件夹具仅以 satisfied 标签自报非空时，补上实际声明的 bytes；不是放松结构化目标的非空覆盖要求。
- 原“写完 outline.json 下一请求即 accepted”断言改为 deliverable_available / verify_existing_artifact；后续 verify 调用、成功候选、调用次数仍保留。
- 原 format-only HTML 哈希失效用例声明完整 HTML 目标，继续验证写入后旧验收失效和重新验收。
- 多目标测试移除无关 XLSX 单值投影，保留 Markdown 与 XLSX 独立目标；已有 execution-context 测试继续覆盖正式目标优先于过时提示。
- 新增经 createStepExecutionBinding → buildStepToolProgressPolicy 的 HTML/PDF 正负例：缺验收、当前验收、旧验收后重新写入、错误 XLSX 产物。多文件独立覆盖、版本重建和恢复负例仍保留。
- 不修改旧录制事件、归档或 replay fixture 内容。两个空回复 replay 的既有失败保留，不改成成功或跳过。

## 验证

| 检查 | 结果 |
| --- | --- |
| 迁移前六文件 | 173 项：166 通过、7 失败 |
| 迁移后同六文件 | 173 项：168 通过、5 失败 |
| 相关 loop 用例（含原哈希失效用例） | 30/30 |
| 产物作者、版本绑定、工作产品、Skill 动作四文件 | 48/48 |
| execution-context、light-delivery、goal-evaluation 三文件 | 58/58 |
| 最终作者目标身份对齐后复核 | 2/2 |
| build:kernel | 通过；生成 dist 不再导出旧入口 |
| 根 typecheck | 全部 workspace 通过 |
| diff --check | 通过 |
| 完整内核 | 1748 项：1725 通过、21 失败、2 跳过 |

计数有重叠，不能累加。173 项同范围对照中消失的两项是“探索后错误 accepted”和“format-only 哈希失效”。留下 schema 顺序、两项评估投影、两项空回复 replay 五项既有失败。

完整内核相对先前 1743 项结果的计数已变化。共享工作区 `src/storage/runtime-history-view.ts`、`src/storage/runtime-history.ts` 相对已打包来源 hash 有变化，本轮没有修改这些文件；完整测试另有 history-artifacts 的 archive 冲突哈希确定性断言失败。保留日志，不能将其简单归因于本次删除入口或宣称完整套件全绿。

本轮产品源码相对执行前副本逐字核对，仅删除旧便利函数，其余 tool-progress-policy 内容一致。源文件清单和哈希在本地证据目录 final-results.json。

## 生效范围与证据

未 commit/push、未重新打包更新 data-agent/report-agent、未重启服务或安装 Desktop。预算、评估投影、意图关键词、Skill 生命周期不在本轮修改范围。

证据目录：`.workspace/artifact-policy-retirement-20261128/`（Git 忽略），含 before.log、after-final.log、migrated-loop-tests.log、artifact-tests.log、contract-tests.log、kernel-full.log、build-final.log、typecheck-final.log、final-results.json 及迁移前文件副本。中间失败尝试也保留。
