# Skill 正式输出契约与交付绑定

修复目标：Plan 已准入的交付目标，经 Skill 的正式输出槽位落到真实文件版本，进入独立物理验收和 Assessment。模型选择目标与槽位，Runtime 执行身份绑定，不要求模型拼接内部声明或抄写版本号。

## 首个断点与边界

真实 Report Agent Run `438b37ec-6fdb-4662-afb9-eaeb28f59fea`、`205db05f-9766-4479-98c9-789abb82a5af` 的命令与文件观察均存在。Skill 动作原先只下沉领域参数，没有传输正式输出用途与目标选择；通用命令已有的 `outputBindings` 因此未被使用。

第二个 Run 的目标、路径和版本正确，但声明出现在 `finishReason=stop`。原采集器只采集工具回合，随后回答修复提示又禁止工具，产生恢复矛盾。第一个 Run 的虚构版本必须继续拒绝；其最终状态为用户取消。

## 契约

在 `agentloop.executors.json` 的 v2 写动作上增加可选 `deliveryOutputs`：

```json
{
  "deliveryOutputs": [
    { "id": "report", "pathInputs": ["output"] }
  ]
}
```

`pathInputs` 引用该动作已有、必填、文本类型的工作区输出路径参数，不能引用不可变源证据输入。一个槽位是完整正式文件集；多文件如 `["main-output", "attachment-output"]` 必须整体选择。不同槽位的路径输入不能重叠。没有此契约的旧动作保持原行为；不根据目标数量、扩展名、文件排序或 stdout 猜用途。

调用命名 Skill 工具时，增加 Runtime 元参数：

```json
{
  "request": { "companies": ["1301"], "periodStart": "202610", "periodEnd": "202610" },
  "output": "reports/prepay-overdue-1301-202610.docx",
  "deliveryBindings": [
    { "targetId": "<Plan 当前准入 targetId>", "outputId": "report" }
  ]
}
```

这组元参数不传给领域脚本。Runtime 展开槽位的全部路径，验证当前 Run/owner/Plan/step、Skill 包哈希、工具授权和准入目标，再下沉为现有命令 `outputBindings`。`[]` 明确表示辅助执行；省略选择不会猜测绑定。

命令执行后由 Runtime 检查实际文件，取得 `bytes/sha256`，经已提交观察生成 `versionId`。只有成功执行及完整文件身份才能绑定。未观察到任一成员时，整个集合不成立，不会退回旧选择。源数据和中间文件保留在 `fileChanges`，显式槽位契约将其与正式输出区分，避免误把完整正式输出诊断为 `partial`。

正式槽位发布成功后，内核通过已有 `verify_artifact_acceptance` 路径检查当前绑定的每个成员。物理检查与模型 Assessment 独立，绑定及检查均不能直接完成任务。修改或删除任一成员使旧版本验收失效；同路径、同内容的新写入也不能冒用旧 incarnation 的验收。

## 恢复与模型视图

- `bind_delivery_target({targetId, artifacts:[{path,versionId}, ...]})` 只选择当前已提交的成功文件身份，不执行生成，不创建目标，不审批完成。显式多文件槽位的全部成员必须齐全。
- 已提交 stop 回合中的旧式版本声明也进入用途解释器，仍受相同目标、文件身份、观察时序和版本检查。内部标签继续不能成为用户答案；有效绑定保留后，单独修复回答格式。
- 回答修复提示允许执行仍缺失的绑定/验收步骤，不再同时禁止其所需工具。
- 当前视图先保留绑定、正式输出候选、当前问题和验收对象，再显示其他文件；完整历史保留在原快照引用。

## Report Agent 迁移

核对该应用的生成动作，把正式 `output` 参数声明为 `deliveryOutputs` 的 `report` 槽位。应用系统提示也需要改为使用 `deliveryBindings`，删除“动作只接收领域参数”“生成后必须用 work_product_progress”“动作不能接收交付元参数”等旧说明。旧动作没有正式契约时，内核不自动猜绑，仍可用结构化选择恢复。

本次在隔离目录复制 Report Skill 并增加契约做真实验收；没有修改 Report Agent 的已安装依赖、业务配置、原数据库或原工作区。代码修复不代表原应用已经升级。

## 验证

`tests/skill-delivery-binding.test.ts` 保存两个真实 Run 的精确提交事件回放，验证正确 stop 声明恢复与错误版本拒绝、30 个中间文件、失败来源和歧义。`tests/skill-action-tools.test.ts` 覆盖正式槽位、授权、单次执行与自动验收、原生沙箱，以及多文件集合更新与不变附件保留。`tests/artifact-version-binding.test.ts` 覆盖当前版本、历史追溯、原子替换、删除与旧验收失效。

真实模型验收脚本：

```sh
node packages/agentloop/scripts/accept-skill-delivery-binding.ts \
  /Users/zhujun/coding/report-agent \
  outputs/skill-delivery-binding-2026-11-27/<fresh-directory> \
  model-286c245e
```

使用真实 conversation 准入、真实规划、原报告脚本与 live Connector、真实模型 Assessment。模型输入、事件、canonical state 和报告文件保存在隔离目录。不得用脚本化模型结果替代此项验收，也不得把 DOCX 结构检查称为视觉渲染通过。

## 本次验收结果

构建通过，116 项定向回归全部通过。连续两次真实 Run `b57f0f0f-ea76-404c-bad9-93eb1cf02280`、`4bc8b3a6-ef4f-4028-a3ba-f506edeb1e12` 均为一次生成、零内部声明、自动绑定及物理检查、真实模型 Assessment 接受后 completed。另一真实模型的 stop 声明恢复分支也完成，单独记录，不计作零声明路径。

验收详见仓库本地 `outputs/skill-delivery-binding-2026-11-27/验收记录.md` 与 `acceptance-summary.json`。DOCX 视觉渲染仍不可用；未升级原 Report Agent。宽域 agent-loop 测试仍有 5 项对照组同样复现的失败，未宣称全仓测试通过。
