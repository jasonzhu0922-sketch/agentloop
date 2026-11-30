# 内核读取工具上下文优化（2026-11-28）

本次保留两个模型入口：`read_result` 读取已授权、已提交的 Runtime Result；`computer_read_file` 读取文件的文本、行窗口、字符窗口和 JSON 结构。JSON 工具不再独立注册。

## 模型接口

- 文件选择使用互斥的 `select.kind=lines|characters|json`，参数分别使用 `startLine/lineCount`、`characterOffset/characterCount`、`itemOffset/itemCount`，避免 offset 单位混用。
- 省略 select 为原有文本读取；JSON 模式省略 queries 为结构概览，空 pointer 读取根值。显式 JSON 解析失败会报错，不自动改成文本。
- 新 schema 不再展示旧文件窗口参数；解析器保留旧 offset/limit/ranges/characterOffset/characterLimit，以支持已有文件调用。混合新旧选择器、未知字段和错误单位被拒绝。
- 续读返回完整 `nextRead={name,arguments}`；JSON 各查询单独返回，末页为 null。文件续读携带 `expectedSha256`，版本变化明确报错。
- Result 续读保留身份、授权和历史视图，不生成新 Result。文件行/JSON 读取保留 revisionId；摘要不替代补丁所需的 revisionId。
- 历史 computer_read_json 回执仍可经原 Result 回读，并由上下文压缩、版本和证据处理逻辑识别。旧工具名不再注册；恢复旧任务时重新执行该工具会被拒绝，需要改用新的文件入口。

## 证据保留边界

上下文压缩器同时识别新入口和历史 JSON 回执；包含 revisionId 的 JSON 回执仍走 JSON 投影，避免被当成普通文本文件而丢失查询值。压缩后保留小值、原始身份、版本和 nextRead。

源文件数组偏移与持久化 Result 切片偏移分别表达。例如源文件 `[100:102]` 的读取值在 Result `/queries/0/value` 内从 0 开始，Result 导航不能带入源偏移 100。相关回归覆盖这一边界。

## 上下文开销

对本次修改前实际读取定义与修改后定义执行相同 JSON 序列化，并使用内核 estimateTextTokens（ASCII 约 4 字符/token）估算：

| 范围 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 读取工具数量 | 3 | 2 |
| 工具定义及 Schema 字符数 | 6,407 | 3,181 |
| 估算 token | 1,602 | 796 |

固定读取工具定义开销减少约 **50.3%**。共享的 content-reference、结构化文件消费和结果读取指导也已缩短。这个数字不包括任务数据、公共决策参数和其他工具，不是完整 Run 的 token 降幅。

## 验证

- 内核 build:kernel 成功；Local Runtime TypeScript 检查成功。
- 读取协议、上下文投影、依赖消费、跨 Run 授权、文件版本绑定、能力目录和调度等 16 个测试文件共 238 项通过。
- computer-tools 中读取、补丁版本和搜索参数相关 15 项专项测试通过。
- 回归覆盖错误单位/混用/未知字段、原始 JSON key、复制 nextRead、末页、版本变化、路径越界、JSON 失败、JSON revision 投影、Result 身份及授权，以及源文件和 Result 切片的偏移区别。
- 更广检查未全绿：computer-tools 的 append、可见目录授权、聚合覆盖共 3 个失败；agent-loop/Provider/Skill 集成检查共 5 个失败，涉及 Planner strict schema、结构化候选、stdout 候选、进度策略和无 hash 写入。均在临时保存的本次修改前读取实现副本中复现，不作为此次读取合并已修复的内容。

尚未进行真实模型任务 Run，也未更新已安装 Desktop 或发布。实际总 token、模型参数错误率、读取次数和任务完成率需要用相同任务的真实 Run 继续比较。
