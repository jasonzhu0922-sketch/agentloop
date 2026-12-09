# 分析结果定位

分析动作的正式 Result 保留 Runtime 计算回执；它不是 stdout 预览本身。先使用当前回执给出的 `interpretationIndexPointer` 和 `materializedAnalysisPointer`。以下为当前分析契约的两个位置，不能混用：

| 所需内容 | 当前分析正式 Result | 完整承接的工作区 JSON 证据文件 |
| --- | --- | --- |
| 分析对象 | `/computationReceipt/facts/analysis` | `/sources/0/value/computationReceipt/facts/analysis` |
| 紧凑事实索引 | `/computationReceipt/facts/analysis/interpretationIndex` | `/sources/0/value/computationReceipt/facts/analysis/interpretationIndex` |
| 领域分析回执 ID | `/computationReceipt/facts/analysis/evidenceReceipt/receiptId` | `/sources/0/value/computationReceipt/facts/analysis/evidenceReceipt/receiptId` |
| 用户业务背景 | `/computationReceipt/facts/analysis/businessContext` | `/sources/0/value/computationReceipt/facts/analysis/businessContext` |

解读文件的 `analysisReceiptId` 使用上表的领域分析回执 ID；它不是 Runtime 外层 `/computationReceipt/receiptId`，也不位于 `/computationReceipt/evidenceReceipt/receiptId`。正式 Result 顶层的 `/evidenceReceipt/receiptId` 同样提供该领域回执身份。

业务解读优先读取紧凑事实索引：先读 `columns` 和 `organizations`，再按实际读取窗口分批取得所需 `rows`，复制返回的续读位置，不预设一个固定偏移就是某类指标。`columns` 对应各行字段，`organizations` 保留名称和组织口径；`id` 与完整 `factCatalog` 一致，保留月份、人数、分母和比例。逐行按 `organizationCode + month + kind + label` 识别事实，再使用该行 `id`；不要猜编号范围或把相邻 ID 当作同一指标。数值 `value` 是小数比例；`null` 表示没有该字段，不能当成零。

确需完整事实目录时，再读取同一分析对象所需的 `factCatalog` 范围。大结果按当前 Runtime 返回的导航和续读信息逐批读取，保留来源身份、批次边界与文件版本；已读到足以支持当前论述的事实就直接使用，不重复遍历同版本索引与完整目录。

遇到指针不存在时，先确认正在读正式 Result 还是工作区证据文件，并回到已返回的导航；不要继续缩短同一个错误前缀碰运气。`stdout` 是字符串，`/stdout/facts/analysis` 不会自动解析其中的 JSON；`/` 表示空键，不是整个文档根。需要查看根结构时使用当前读取接口提供的根选择方式或省略选择器，不把猜测的 `/` 当作通用根路径。具体读取能力及参数由当前 Runtime 提供。

渲染器接收完整证据文件，不受模型预览长度影响。事实索引只描述内容位置；来源身份仍由正式 Result、输入证据和 Runtime 计算回执证明。
