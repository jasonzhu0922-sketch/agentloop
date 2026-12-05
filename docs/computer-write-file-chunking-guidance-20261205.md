# computer_write_file 主动分段写入说明

日期：2026-12-05。针对本机 Desktop Run `1abe516d-4d40-42d0-81ca-89880e6f1186` 两次整份 HTML 生成触及 16,384 输出 Token 的问题，按用户要求修改工具说明，让模型在调用前自主选择一次写入或分段写入。

## 改动与兼容范围

- `computer_write_file` 描述明确：短文件可以一次写完；长文件或输出长度不确定时主动分段，为 JSON 转义及其他参数留余量，不需要等到截断才允许分段。字符资源上限不是 Token 预算。
- 使用一次 `create`，等待成功回执，再沿同一路径 `append`。用户要求自包含单文件时，最终仍为一个文件。原有精确续写、补丁插入及不确定副作用核对规则保留。
- Runtime 的工具描述投影与写入上下文同步去掉“优先一次写完整”的措辞，避免覆盖工具建议。
- 不新增强制分块大小，不变更工具名称、schema、授权、文件副作用、回执、事件、持久化、历史恢复、交付协议或模型输出上限。已有完整单次调用继续接受。
- 影响链为 `RunService → createCoreTools → createComputerTools` 及执行轮工具投影；Local Runtime/ Desktop、Multi Runtime、Data Agent、Report Agent、HR Agent 共享该内核能力。已检查下游 RunService 使用和 Data Agent 的写入授权插件，现有参数契约仍成立。本轮未安装或运行下游业务应用，不能宣称业务兼容验收通过。
- 修改静态工具描述会合理失效旧工具目录前缀；本轮没有调整工具排序、schema、消息布局或权限。原有动态恢复预算继续存在，不新增每轮动态字段。

## 验证

- `bounded-authoring.test.ts`、`prefix-cache-contract.test.ts`、`history-prefix-contract.test.ts`：49/49 通过，含单次完整写入、分段续写、截断恢复，以及 Chat Completions/Responses 的 SDK 发送体布局契约。现有单次写入测试同步检查主动分段说明可见，同时仍成功写入完整文件。
- 内核、Local Runtime、Desktop 构建通过；本轮文件 `git diff --check` 通过。
- 隔离 Desktop 回环 HTTP 定向测试：3/3 通过，覆盖写入/命令工具准入、真实 HTTP 模型适配器 Run、已有 HTML 产物附件下载。使用受控模型/HTTP fixture，不是实际供应商验收；测试未中断用户 Desktop。
- 扩展 `computer-tools.test.ts`：77/81 通过，4 项失败在包含原有暂存改动、排除本轮修改的隔离源码副本中全部复现，分别为转换/补丁旧描述断言、缺失目标 append 错误码断言、可见目录拒绝断言。
- Local Runtime 扩展测试：10/11 通过，第一项要求模型至少调用三次的断言失败。使用模块解析 hook 将内核切回改动前隔离源码后，同一失败复现。
- Desktop 全文件初次运行受沙箱回环监听 `EPERM` 限制，未视为通过；允许本机监听后仅重跑上述三项相关链路检查，全部通过。

日志在 `/tmp/agentloop-write-guidance-*.log`。未重启当前 Desktop、未重跑原 Run、未调用真实供应商，主动分段能否减少截断和耗时仍需新的真实模型 Run 验证。未提交、推送或发布。
