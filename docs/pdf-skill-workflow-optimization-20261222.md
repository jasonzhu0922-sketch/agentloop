# PDF Skill 页操作流程优化与验证

本次将平均拆分、按指定顺序合并所需的依赖导入、真实文件读取、版本核对、页操作和页级核验收敛到 PDF Skill 自有脚本。正式输入绑定、当前权限核验、版本回执、产物登记、候选与最终交付继续由原有 Runtime 路径负责。没有修改通用内核实现、前缀布局或 data-agent，也没有降低完成标准。

## 样本逐动作核对

只读检查用户指定的两个 Run 归档，没有重新执行其原始 PDF。计数按 `tool.planned` 和 `model.request.started`，不将 Action 租约/提交事件重复计为调用；耗时为 Run 的 `finished_at - created_at`。具体序号、每个工具耗时与输入版本在 [baseline.json](../verification/pdf-skill-workflow-20261222/baseline.json)，复核脚本为同目录 `audit_samples.py`。

### feb3e7ca：14 页平均拆为两个文件

| 动作 | 提供的事实或能力 | 处置 |
| --- | --- | --- |
| load_skill（Runtime） | 已选 PDF 方法的精确正文、包版本与执行根 | 保留 |
| materialize_source_file | 原始 PDF 的真实字节、本地路径、大小、SHA-256 和来源回执 | 保留；无已准备本地路径时必要 |
| read_source（第一个正文块） | 文档文字，返回约 11,001 字符的结果 | 页数平均拆分不依赖这些文字；本路径不调用 |
| 单独 import pypdf / 输出版本 | 当前解释器能导入 pypdf，版本为 6.18.1 | 检查有价值，但在实际处理命令内完成即可 |
| computer_write_file(split_pdf.py) | 生成本次临时处理程序 | 由包内受版本管理的脚本替代；特殊页选择仍可另写程序 |
| computer_run_command(split_pdf.py) | 真实读取、取得 14 页、拆成 7+7、重开并核对文字顺序与 MediaBox | 保留处理与核验；改用包内完整操作 |
| register_artifacts（Runtime） | 两个文件的不可变登记版本及可下载引用 | 保留 |
| 最后模型答复及正式发布 | 用户可用的交付说明及终态 | 保留 |

原样本：7 次工具、7 次模型请求，其中执行阶段 5 次；11.791 秒。最后答复属于模型调用，不另算工具调用。

### 10530f08：两个既有 PDF 合并

| 动作 | 提供的事实或能力 | 处置 |
| --- | --- | --- |
| Runtime 的两项 execution.input.prepared | 明确 part1/part2 路径、各自版本和大小；PDF 二进制预览没有正文 | 保留；已经确定输入，无须重新发现 |
| load_skill（Runtime） | 同一 PDF Skill 的精确方法与执行根 | 保留 |
| computer_list_directory(.) | 当前目录六项条目的存在性 | 没有新增目标文件选择、版本或合并顺序；本路径直接使用绑定输入 |
| computer_run_command（内联脚本） | 真实读入、7+7→14 页、提取文字比较和输出大小/哈希 | 保留处理与核验；改用包内操作。脚本末尾另枚举 inputs 目录也不影响结果，无须保留 |
| register_artifacts（Runtime） | 新 PDF 的正式登记版本与下载引用 | 保留 |
| 最后模型答复及正式发布 | 对已登记结果的用户交付 | 保留 |

原样本：4 次工具、5 次模型请求，其中执行阶段 3 次；7.557 秒。两个输入已充分绑定；文件存在性仍由实际读取检查，当前来源、权限与版本核验仍由 Runtime 和处理动作各自负责。

## 实现及职责边界

- `packages/agentloop-skills/skills/pdf/SKILL.md`：先按任务选择所需事实。页数平均拆分和已确定顺序的合并不先读取正文或枚举目录；缺输入、顺序有歧义、按内容拆分和版式任务仍保留相应读取、发现或用户澄清。
- `skills/pdf/scripts/transform_pages.py`：一个命令完成 pypdf 导入、全部输入字节读取、SHA-256 核对、页操作、输入处理期间的版本复查、输出重开及页数/顺序核验。拆分余页按前部优先分配，不生成空文件；合并严格使用参数顺序，不按文件名排序。
- 页核验对比解码后的内容流、资源（包括图片）、页面框、旋转、UserUnit 和注释。注释中的页树/页面反向引用不参与哈希；这不是整份文档的语义等价证明。书签、签名、可访问性和交互表单属于额外需求时，应使用相应流程核验。
- 文件路径来自 `priorArtifactInputs` 或准备回执的 `evidenceReceipt.sourceRefs`。当前投影可能不保留工具结果顶层 path/sha256，但正式 sourceRefs 仍可直接消费，无须通过目录重新猜测输入。
- 调用使用现有 `computer_run_command`、`cwd=@skills/pdf`、整参数 `@workspace/<path>` 别名及正式 `outputBindings`。没有新工具、执行器 manifest、通用 PDF 分支或新的状态账本。脚本 JSON 只作为既有 Action/Result 的处理回执，不替代授权、登记或发布事实。
- 全部输入、输出内容核验后才创建交付文件，不覆盖已有文件。同步写入失败会清理本次已创建的输出；进程被强杀或存储效果不明确时，仍须核对现有回执/文件，不能据此声称原子事务或盲目重放。

各阶段继续消费同一正式目标：Resolver 选择输入，Runtime 绑定版本/工作/权限，Execution 选择页方法和输出路径；处理结果进入既有 Action/Result，Runtime 登记与发布独立核验。此次改动只改变 PDF 方法正文及包资产，Skill 更新应按现有包哈希重新加载并使旧正文前缀失效；不改变 Prompt 布局策略。

## 调用数、耗时和交付正确性

以下为合成 PDF、固定模型响应、真实 Runtime 执行/登记/发布的离线验证。耗时包含 Run 执行，不含夹具生成、上传解析和重开后的断言。与上面的真实模型历史 Run 不构成同文件、同模型的受控速度对照，不能据此宣称真实业务提速比例。

| 场景 | 工具调用 | 模型请求（含 Resolver/方法选择） | Run 耗时 | 结果 |
| --- | ---: | ---: | ---: | --- |
| 上传后平均拆分 | 4：加载、准备、处理、登记 | 5 | 353.192 ms | 14→7+7；有真实准备回执、正式发布和可下载版本 |
| 已绑定文件平均拆分 | 3：加载、处理、登记 | 4 | 278.392 ms | 14→7+7；直接使用 priorArtifactInputs |
| 两个已绑定文件合并 | 3：加载、处理、登记 | 4 | 260.937 ms | 7+7→14；按指定顺序、正式发布和可下载版本 |
| 缺失输入（故障注入） | 2：加载、失败处理 | 8 | 300.075 ms | 处理仅一次；input_missing；零登记、无正式交付 |
| 缺失 pypdf（-S 故障注入） | 2：加载、失败处理 | 8 | 240.172 ms | 处理仅一次；dependency_missing；零登记、无正式交付 |

失败夹具故意继续提交无产物候选，以验证原有完成门禁拒绝它，因此额外模型请求包含候选拒绝及恢复拒绝；这不是正常模型在输入缺失时的澄清效率验收，也没有优化通用 Recovery。缺依赖直接脚本场景使用真实已存在的输入；Runtime 故障注入中依赖导入先失败。两者均没有安装依赖或替换输入。

证据为 [runtime-results.json](../verification/pdf-skill-workflow-20261222/runtime-results.json)、同目录两项 failure JSON 和 `runtime-tests.log`。脚本级 16 项回归另外覆盖奇数页 15→8+7、指定顺序（反字母序输入）、无文字图片页拆分再合并、图片资源篡改与页逆序检测、缺失合并成员、版本变化、权限拒绝、无效/加密 PDF、已有输出保护、空分片拒绝以及中途写入失败清理。见 [script-results.json](../verification/pdf-skill-workflow-20261222/script-results.json)。

## 验证范围与手动验收

已执行：

- Python 脚本回归：16/16。
- Skills 包完整测试：9/9，其中包含上述 Python 回归入口。
- PDF Runtime 流程：3/3 测试，覆盖 3 条成功路径与 2 条失败路径；成功交付在宿主重开后仍可下载，非所有者读取被拒绝。
- 相关内核契约：81/81，覆盖来源准备、执行器、分组交付及 Chat/Responses 前缀更新和撤权契约。
- Local Runtime / Desktop Skill 加载与隔离：7/7。
- Skills 包自身 `tsc --noEmit`：通过；包 dry-run 确认 SKILL.md 和 transform_pages.py 均包含在发布文件中，未发布。
- 新增测试扩展类型检查：受未改动的 `packages/agentloop/tests/runtime-test-helpers.ts:48`、`:49` 两处 `resultRef` 类型诊断阻塞。新增文件未报诊断，不将整体检查标为通过；详见 `typecheck.log`。未修改该无关公共测试辅助文件。

这些是源码与合成消费路径验证。没有调用真实模型、重放原业务 PDF、安装/重启生产 Runtime 或部署包；不代表真实业务验收通过。不涉及 data-agent，未检查或宣称其兼容。

用户手动验证时先让目标 Runtime 加载更新后的 PDF Skill 包，再执行原上传拆分及后续合并。检查两份页数、页序、图片/页面外观和新合并件，确认都已登记并可下载；动作记录应保留必要准备/核验，但不出现无关正文读取、重复目录发现或独立 pypdf 探测。若真实任务依赖正文分类、特殊交互特性或出现新故障，以对应事实决定新增操作，不机械限定调用数。

复验入口（仓库根目录）：

```sh
python3 -B packages/agentloop-skills/tests/pdf_page_transform_test.py
node --test packages/agentloop/tests/pdf-skill-workflow.test.ts
npm test --workspace @zhujun/agentloop-skills
```
