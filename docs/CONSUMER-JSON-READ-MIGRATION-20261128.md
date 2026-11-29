# 消费方 JSON 读取迁移指令（2026-11-28）

可将以下正文交给 data-agent 仓库的 Agent 执行：

请在 data-agent 仓库适配内核 JSON 文件读取接口的变更，保留现有业务查询、计算与语义规则，不把应用能力迁入内核，也不因新表格工具存在就替换现有计算工作流。

1. 先核对实际依赖的 @zhujun/agentloop 版本和运行服务加载路径，确认使用包含新接口的构建。源码、依赖安装、服务重启和真实 Run 验收分别记录，不能只改 Skill 文本便声称已生效。
2. 搜索源 Skill、references、执行清单/输入输出 schema、脚本生成的 next_read/read_windows/read_batches、示例及测试中所有 computer_read_json。仅修改权威源与生成逻辑；不可批量篡改历史 Run、旧回执、内容寻址包或历史验收证据。
3. 旧调用 {path,queries:[{pointer,offset,limit}]} 改为 computer_read_file({path,select:{kind:"json",queries:[{pointer,itemOffset:offset,itemCount:limit}]}})。不要把 queries 留在顶层，不把 itemOffset 与行号/字符偏移混用。JSON profile 为 select:{kind:"json"}，根值为 queries:[{pointer:""}]；精确保留空白、转义和 key。
4. 回执返回 nextRead={name,arguments} 时直接复制；文件续读保留 expectedSha256。若应用自己的脚本仍生成旧 next_read.queries/read_batches.query，则迁移生成端及消费者到新结构，保留每批范围和完整性，不只在文字里改工具名，不把多批合并为超大调用。
5. read_result 继续只读已提交 Runtime Result：使用 resultId 和 envelope pointer；不要把文件 path、sourcePointer 或 computer_read_file.select 传给它。JSON 文件读取回执里的 resultPointer 用于读取已存窗口，sourcePointer 指向原文件，二者偏移不同。stdout 字符读取仍用 read_result 的 characterOffset/characterLimit。
6. 新文件行窗口为 select:{kind:"lines",startLine,lineCount}，字符窗口为 select:{kind:"characters",characterOffset,characterCount}；不要与旧顶层 offset/limit/ranges/characterLimit 混用。旧文件参数虽暂可恢复已有调用，新的 Skill 指导不再生成它们。
7. 若权威源中引用旧 computer_summarize_table_artifact/computer_aggregate_table_artifact，另行按新内核 README 审查并迁移；computer_inspect_table 只检查结构，computer_compute_table 必须有 source:{path,sha256} 和显式 tables。不得为了迁移读取接口而强行重构业务 SQL 或既有 compute-result。
8. 添加针对生成回执和真实接口的回归：profile/root/nested JSON Pointer、数组续页、批次边界、版本变化拒绝、原始 0/false/NULL/空数组、超大对象子字段读取、无重复查询/提取。运行原有测试，再用隔离真实 Run 验证“检索知识 → 有界读取 → 原查询/计算 → 回答”完整链路。
9. 最终交付修改清单、测试结果、实际内核构建来源、服务是否已加载，以及至少一个真实 Run ID 和事件证据。未完成安装/重启/模型验收的部分明确标注。未经明确授权不推送、不发布、不改生产。

内核契约参考：/Users/zhujun/coding/agentloop/packages/agentloop/README.md 的 Reading files and committed evidence / Table inspection and computation 两节。
