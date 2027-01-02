# 运行排障

仅入口命令失败时读取。

- 使用 managed Python 3.11+。
- 业务数据只由 Runtime 调用管理端已注册并绑定的 MCP 工具获取。先运行 prepare-inputs，按其 calls 原样调用；脚本不连接 MCP。
- 用 materialize_result_json 保存正式 Results，以 input-file 交给 prepare-inputs 和 generate。来源文件不得手工重建。
- 跨页缺口只读取已取得的同一结果；参数或上游失败按正式回执修正，不盲目重试。
- 输出必须在当前工作区；发布依据是当前文件版本及有效验收回执，不能以 OUTPUT_FILE 文本或历史文件代替。
