# 百炼 DeepSeek 4.1 Flash 执行范式实模验收

**整体尚未验收通过。** 仅纳入百炼 deepseek-v4.1-flash 的 3 个合成任务。三个 Run 均正式提交。CSV 汇总通过，灯塔文件读回及画面通过但正文含未绑定链接，仓库问数结果正确但缺少派生计算成功回执。 2027-01-01，隔离 data-agent 以候选锁文件安装，内核 SHA-256 为 `9f4eb76b9591da2720d540a30339a45eb81b7cb6ae3b22cb33a1cd1619735fd9`。四个包的 700 个 dist 文件逐字节核对一致。[逐请求计量及正式事件摘要](runs.json)按模型分组，验收统计只读取 deepseek-v4.1-flash 组。未在运行中切换安装、私有数据源或配置。模型未经脚本代答，按现有首决策、Resolver、Planner 和 Execution 入口工作。auto_approve，仅检查正式发布与可用回执，单独对照用户要求评判。

## 已配置百炼 DeepSeek 4.1 Flash

同一供应商模型名 deepseek-v4.1-flash，data-agent 配置键 deepseek-v4-flash。history-prefix-v1，每题独立数据库与工作区。只允许配置的百炼 Chat Completions 端点，禁重定向，单请求最多一次尝试。HTTP 发送前占用上限，实际 3 个 Run、16 次请求、16 份 usage，授权上限分别为 3、24。阶段、工具、请求字节和指纹见 JSON。耗时从启动本题至 Run 空闲，排除后续复核。

|合成任务及 Run 前缀|正式状态|请求|耗时秒|输入|其中缓存读取|未缓存输入|输出|独立核查|
|---|---|---:|---:|---:|---:|---:|---:|---|
|仓库问数 1f185e8e|completed|8|39.024|344308|201216|143092|1081|数值正确，计算回执缺失|
|灯塔文件 2aff2b05|completed|4|21.586|72177|23040|49137|1528|正式文件和画面通过，正文含额外未绑定链接|
|附件汇总 eaf0fd39|completed|4|10.215|75824|24064|51760|522|完成读取、提取和计算，数字正确|
|合计|3 次正式提交|16|70.825|492309|248320|243989|3131|不据此推算账单金额或优化收益|

- 仓库问数通过 createDataAgent、Skill、真实宿主 MCP 和领域视图运行。外部目录和查询后端由 tests/support/mcp-query.ts 的合成夹具替代，不验证 SQL 执行、真实目录覆盖或数据库语义。概览动作超出夹具支持，返回不可用回执。首次查询缺少结构，事件 154 拒绝。模型沿原上下文补充 project 后，事件 180 成功，实际一次取数。请求别名 sample_value，返回物理列 value。North 17、East 43、South 20，合计 80，最大 East 占 53.75%，答案正确。事件 205 的 descriptive_summary 无可用回执，之后直接提交。隔离脚本选用的 Homebrew Python 缺 pymysql，已复现 worker 停止。换用应用配置的 Python 3.12.8 在独立副本上复核，得到 sum 80、max 43。复核不追认原动作成功。未取得宿主要求的完整派生计算证明。
- 灯塔与附件通过候选包 RunService、默认 Resolver/Planner 及已核验的隔离标准执行器运行。灯塔写入、登记、终态提交分别见事件 49、75、100。以 Runtime 产物接口下载[正式 SVG](lighthouse.svg)，2349 字节，SHA-256 为 `95f36b79ebff8d3ef0cdd962ab7ee2e4d5c8d7719f0867562dc5b5738b2b7faa`，与登记版本一致。XML 可解析，[无头 Chrome 渲染](lighthouse.png)可见红白塔身、黄色光束和蓝色海浪。正式正文除相对路径外还含 sandbox:/mnt/data/lighthouse.svg，后者未对应独立登记地址，未验证 Desktop 点击行为。
- 附件 inventory.csv 只有区域、数量两列。蓝区 17、绿区 43、红区 20。事件 52 和 55 读源并提取表格，82 的 tableComputation 对三行完整处理，提供分组和合计。最终答案合计 80、绿区 53.75%，与独立重算一致。

## 适用范围

未向供应商发送私有业务数据。没有重跑 fea48aa2、d84ea66e、a3b8f50c 或 b14d333e。未验证原始私有查询、联网查阅、历史目标催促续作、真实 Desktop GUI、Responses 实模、跨宿主实模及迁移前同任务实模成本。此次没有新增付费重试、修改运行服务或发布。

[其他模型历史记录](local-history.md)仅供追溯，不计入样本或验收结论。

## 仓库问数计算回执复核

原 Run 为 `1f185e8e-81c4-487a-bc8b-d5d2d8eae830`。严格说，**失败回执已正式提交，缺少的是成功的计算结果**。本次复核未调用模型，未改动原 Run。

1. 事件 180 成功查询，三行完整。197 调用 compute_result 的 input_result_handle 与 180 的 result_handle 一致，输入副本的 SHA-256 与查询回执一致。实际字段为 value，模型选了正确的物理列。合成目录及查询由 tests/support/mcp-query.ts 替代 SharedPython.catalog，计算走真实 SharedPython.resultCompute。查询成功没有验证 Python 计算环境。
2. 原隔离脚本在 createDataAgent 时显式指定 Homebrew Python 3.14.5，偏离应用配置。scripts/python_worker.py 第 49 行在加载 result_compute 入口前先导入 gateway.database_connection，该模块第 5 行导入 pymysql。隔离解释器缺此模块。复现时在计算入口前触发 ModuleNotFoundError。原 Run 只保留通用错误，异常位置来自受控复现。
3. python_worker.py 第 141–143 行将异常转为仅含 id 和 error 的响应。src/shared-python.ts 第 153–168 行要求 stdout、stderr、exitCode，遇到这种响应会停止 worker 并拒绝请求。src/mcp/semantic-retrieval/service.ts 第 201–204、1574–1576 行把异常转为 external_operation_receipt_unavailable。事件 203 为 action.failed，204 已提交失败 Result，205 外层操作失败、内层执行状态 unknown。事件 207 更新领域上下文，223 选入 7/7 份工具证据。失败发生在计算生产端。
4. [单变量对照](compute-worker-comparison.json)使用同一合成文件副本及 descriptive_summary(value)。原解释器失败，仅在其临时模块路径加入 PyMySQL 后成功，应用配置的 Python 3.12.8 也成功，撤去临时路径后原解释器再次失败。两次成功得到 sum 80 和 max 43，均验证输出关联原输入哈希。没有安装或修改全局依赖。
5. 事件 206 允许继续，之后没有其他计算动作。事件 221 提交答案，225 跳过审阅，226 的两个 criterion 只引用 candidateOutput，230 正式提交。data-agent 的工具计算要求见 src/agent.ts 第 353 行，本次交付条件没有单独核验派生计算。原查询只投影仓库和数值。即使 descriptive_summary 成功，其结果也不含占比。43 ÷ 80 等于 53.75%，可从三行独立复算。原 Run 未取得该比例的工具计算凭据。
