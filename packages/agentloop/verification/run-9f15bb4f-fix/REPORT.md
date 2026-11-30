# Run 9f15bb4f 内核修复交付

日期：2026-11-29（Asia/Shanghai）。HEAD：`9327a5ea88a7198be5c890cf8090b46429a1bc8e`；构建包含未提交源码，不能由 HEAD 或 package version `0.1.0` 单独识别。未提交、推送、发布、安装，未修改 data-agent、运行配置，未重启服务。

## 修复结论

1. **物理身份丢失的首次边界是 executor→工具适配。** `readContentReference` 原来摘要 UTF-8 解码后的字符串，适配再把它提升为物理摘要；缺少根 bytes 又让 reducer 建立弱版本。现在所有读取根 sha256/bytes 均指完整原始文件，字符 windowSha256/批量 contentSha256 单独命名。PNG 不再伪解码；返回二进制诊断、真实身份和 metadata 观察路径。文本读取核对读前、实际读取流、读后三份摘要，变化重试一次并 fail closed。
2. **恢复证据丢失在新 leaf 输入选择与 transcript 重建。** 新 leaf 按准入目标/显式 Result 选择相关观察、来源文件和检查，保留原 step/持久事件 seq，排除无关 retired 状态和模型完成结论。磁盘重观察使修改/删除使旧检查、旧绑定失效。承接写入既有事件日志，重开可重建。新 leaf 的 producing Result 通过现有 inputResultRefs/admission/读取机制消费。重建同时保留已提交 admittedEvidenceKinds；否则 Assessment 虽看到回执仍不能使用其事实。
3. **动态工具不可发现发生在宿主目录边界。** `RunService.toolCatalog(): RuntimeToolCapability[]` 正式枚举 `bind_delivery_target`，包括 scope/availability；公开描述符 `DELIVERY_BINDING_CAPABILITY`。实例仍由 Kernel 按当前作用域创建，插件不绕过。跨 actor/run/plan/step、未准入目标、不完整文件集、陈旧版本继续拒绝，绑定前额外核对磁盘真实身份。
4. **无进展解释失真与重复拒绝。** 已生成、检查通过、计算无 pending、仍缺来源证据分别保留；Assessment 收到真实当前状态和具体缺口。接受图片后缺其他证据的无进展窗口在 3 轮提示、5 轮交 Assessment。相同 prepare 参数先移除 `_agentloopContext`，稳定序列化后比较；变化的进度文字与对象键序不能逃避三次有界纠错。自动验收 prepare 亦加上限。

未增加 data-analysis/饼图特例、未取消 source_summary 阻塞、未降低身份要求、未增加步数、未强制成功。

## 受控证据

`replay-result.json` 使用真实 PNG 与原 #461/#697 回放：

| reducer | #461→#697 最终摘要 | bytes |
| --- | --- | ---: |
| 原旧包提取 reducer | 27782ce0…ce58b | 91587 |
| 本轮前构建 reducer | ee272872…0735 | null |
| 修复 reducer | 27782ce0…ce58b | 91587 |

仅旧 #697 不制造物理身份；新字符读取真实 PNG 返回原始字节摘要 `27782ce04b119e6b967b140ee4f65f4b43cf6c5050232c7c8df8868e192ce58b`，大小 91587，准确说明不可按 UTF-8 解码。旧失败事件原样保留，没有改写成成功。

## 测试命令与真实结果

工作目录为仓库根；日志均在 `logs/`。

- `npm run build:kernel`：通过。
- `node --test packages/agentloop/tests/run-9f15bb4f-kernel.test.ts`：**13/13 通过**。覆盖真实 PNG 读取→观察→绑定→验收；文本 characters/lines/json/metadata 同身份与 stale pin；旧读降级；选择性恢复、不重生成、不自动接受；修改/删除与 SQLite 关闭重开；目录/启用/显式禁用/未知工具/跨作用域；来源缺口/有界 Assessment；变化进度文字下三次 prepare 拒绝；读取期间变化、连续两次恢复后的删除/重建时序。
- `node --test packages/agentloop/tests/{run-9f15bb4f-kernel,file-read-protocol,content-reference-flow,work-product-context,work-product-observations,artifact-version-binding,repair-loop,recovery-transcript,recovery-retained-steps,candidate-recovery-chain}.test.ts`（zsh 展开）：**122/122 通过**，`targeted.log`。新增回归已加入 kernel suite。
- `node packages/agentloop/verification/run-9f15bb4f-fix/replay.mjs`：真实事件受控 A/B/C 回放通过，详见 `replay-result.json`。
- `npm run test:unit --workspace @zhujun/agentloop`：**490/491**；TiDB 迁移旧测试期待 information_schema 查询，实际实现为 SHOW CREATE TABLE；修复前源码快照亦复现（`9f-baseline-goal.log`）。
- `npm run test:kernel --workspace @zhujun/agentloop`：**903/908**。未全绿：command-sandbox 测试进程在 Node 26.0.0 native callback assertion 退出；Skill OS 沙箱受 `sandbox_apply: Operation not permitted` 限制；历史查询和 runtime-records 测试进程有既有失败；旧 no_progress 测试期待 RUN_LIMIT_EXCEEDED，实际已有有界 STEP_NOT_COMPLETED。相同失败在修复前快照复现，保留 baseline 日志，未为通过本轮而改写这些契约。
- `node --test packages/agentloop/tests/computer-tools.test.ts`：**78/80**；append missing 的旧诊断文本预期、visible directory 的旧拒绝预期均在修复前复现。本轮只更新 metadata 新 selector 导致的 schema 数量断言。较早直接运行 agent-loop.test.ts 的 3 个既有失败亦在 baseline 复现（Planner key order、两项旧候选投影预期）。
- 性能计时用例在一次并发广测有失败，单独复跑 **7/7**，最终 kernel 广测该项通过；未调整时间阈值。
- 本地 tarball 解包后 **418 个 dist 文件全部与来源清单逐一匹配**；解包包的公开 API、toolCatalog 和 PNG 读取 smoke 通过（`packed-smoke.log`）。

完整 RunService 测试使用真实文件、真实 SQLite、Plan admission/revision、正式 Result、tool execution、Assessment 与 Terminal Committer；模型/assessor 为受控适配器。它证明 PNG 只生成一次，新 leaf 正式读取 producing Result 后完成恢复。**这不是外部模型真实 Run，也不是已安装 data-agent 服务验收。** 关闭重开验证事件投影/身份/绑定/检查，不代表做过已安装服务中断重启验收。

## 包、来源与边界

可供后续接入：`zhujun-agentloop-0.1.0-file-identity-recovery-c671062ae693.tgz`

- 包 SHA-256：`c671062ae693ae053a4d12fb350e0db0df06ef0ec3cde3a0d6b58f96ff067bca`
- 源码树清单摘要：`ce25c36e21d2af403bdca3f11b97240bb1d805bb8e45f6a16a21d236a88831b4`
- dist 树清单摘要：`6d6204004cc18317b1204e6fc5d4d3d74659d4892db8be29a42ca148442f8a45`

`provenance.json` 包含每个源文件、构建文件的路径/大小/SHA-256，输入 vendor 包和 lockfile 摘要、HEAD、dirty 标志及本轮前源码快照差异。树摘要算法为对按路径排序的 `{path,bytes,sha256}` 数组进行紧凑 JSON 编码后 SHA-256。`SHA256SUMS` 校验包、清单、差异与回放结果。

仓库已有大量无关未提交修改；本包包含当前工作树内核的既有变更（包括此前通用文件验收变更），不是从纯净 HEAD 单独构建的最小补丁。初始 status 与随后源码快照之间曾出现临时 tool-compatibility scaffold，最终构建时已不存在；`task-source.patch` 是与该捕获快照的可审查差异，包含这一背景差异，不将它归为本轮独占改动。原 status 已保存，未清理或回退其他工作。

正式 API 与迁移说明：`docs/KERNEL-FILE-IDENTITY-RECOVERY-HOST-API-20261129.md`。data-agent 后续必须用正式目录刷新管理 UI/持久开关，区分旧目录缺项与用户显式禁用，并落实 prior Result 消费和 Planner source_summary 应用策略。本轮不安装包，不证明消费端已经恢复。npm 默认缓存不可写，打包使用 `/tmp/agentloop-9f15bb4f-npm-cache`，未修改全局 npm 权限。
