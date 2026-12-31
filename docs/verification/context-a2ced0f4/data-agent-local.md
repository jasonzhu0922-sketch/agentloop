# data-agent 本机内核升级与原题复验

2026-12-29，原始 Run `a2ced0f4-861a-4d1b-a4ca-acd0a8ca953e`。本次仅在本机 data-agent 发布内核。获得授权后向原配置模型发送了一次 demo 库存题验证所需的数据。未在其他场景发起真实查询。

## 安装与服务

- AgentLoop 基线 `fcb0bb880b6a7067768528a00abe2822d37c0820` 加本轮未提交源码。交付目录中的 kernel.patch SHA-256 为 `4d11f23e2143903c8db1308f5cedca36a30cb1b70f9787a496cc0a98918e635f`。采用 data-agent README 的单包交付方式，隔离编译后打包，未更改 AgentLoop 公共发布通道。
- 原包 `9eaf81084cf6`，新包 `vendor/zhujun-agentloop-0.1.0-908146777c48.tgz`，SHA-256 为 `908146777c4820ebcdca3c7857c6ceeb427820c18fab730aebaa6aeb4f9a5ec0`。隔离安装与实际安装的锁文件一致。与升级前相比只有内核路径和 integrity 改变。npm 离线重新安装时报告 77 个包变更，未引入其他锁定版本变化。新包 dist 与隔离编译结果逐文件相同。Planner 和 Resolver 共用该内核。
- 宿主 HEAD `a98973a7`，有既存未提交的问数逻辑与测试变更。此次不修改宿主业务源码、语义库、Skill、原测试或运行配置。安装后类型检查通过。验证目录为 data-agent 下的 `data/agentloop-deliveries/lifecycle-a2ced0f4-yejT0q`，original 保存升级前清单及内核副本，旧 tgz 仍在 vendor。
- 执行器预检通过。只读核实 Redis 中 running 为 0 后，正常停止原本机启动器，沿用 npm start。进程从 65588 切换到 15741，工作目录为本机 data-agent，隔离执行器就绪，8810 登录页复查 HTTP 200。服务启动未单独报告内核字节摘要，已核实启动前后的依赖路径和文件。未在服务账户再运行一次业务请求。

## 原题真实验证

原问题为“最新库存快照中，各原料类别的库存金额分别是多少？” 使用宿主 verify-domain-context-live.mts、demo、deepseek-v4-flash，实际模型 deepseek-v4.1-flash。正常内核装配、history-prefix-v1、auto_approve、prefer_compiled、compact-v14。独立 SQLite 和工作区，关闭共享记忆采集、召回与元数据缓存，未用反事实消息改写。原题运行在新包安装后、常驻服务重启前的独立 data-agent 进程。

|样本|结果|模型请求|工具调用|总 Token|未缓存输入|峰值输入|秒|
|---|---|---:|---:|---:|---:|---:|---:|
|原归档 a2ced0f4|预算失败，无 SQL|10|20|742748|344959|116330|43.910|
|同版宿主旧内核 e9822814|完成|6|8|271250|184991|79788|57.058|
|同版宿主新内核 fe3fd2b8|完成|6|5|232409|135670|66178|16.583|

旧包同题对照为此前已有的 `e9822814-3935-4b9c-9a3e-8f633a96fb18`，目录 `outputs/domain-context-live-20261215/run-YV1fFt`。新 Run 为 `fe3fd2b8-07bf-4ead-a375-137df601b607`，目录 `outputs/domain-context-live-20261215/run-7SLJLf`。二者记录的 27 份源码摘要、模型配置、运行设置和目录版本相同。总 Token 相差 14.3%。旧包发现 5 次，新包发现 1 次，工具路径和时延有波动。与原归档相比，宿主已独立改过候选展示与问数契约。各一次观测，不能分离内核对 Token、耗时或正确率的独立贡献。

新 Run 有 171 条事件，5 项正式 Result 的生产调用与 SHA-256 一致。完成一次 Skill 加载、一次语义发现、两次准备、一次 SQL。首个准备在 /queries/0/mapping_ids/0 被拒，seq 85 的 after_correction 在 seq 87 触发 require_strategy_change。模型撤去无效映射，seq 111 成功，seq 113 确认真正进展。没有重复相同操作、历史回读、失败报告或重规划。

|请求|工具数|实际输入|未校准 / 校准估算|原生工具字符|历史 / Runtime 字节|
|---|---:|---:|---:|---:|---:|
|首次决策|1|9766|—|—|127 / 5198|
|执行 1|9|19512|20663 / 20663|3569|1236 / 25069|
|执行 2|13|37200|36987 / 36987|32248|33832 / 38220|
|执行 3|13|41619|40519 / 40753|32248|33832 / 52224|
|执行 4|16|56627|54073 / 55541|60598|67635 / 52835|
|执行 5|18|66178|61807 / 64726|60598|67635 / 79725|

总输入 230902，输出 1507，usage 六轮齐全。末轮两份部分结果未获得精确承接，保留在原生历史。五次执行的 domainTransferred 和 splitMembers 均为 0。宿主没有接入 coveredResultPointers，原离线模拟的分页移交效果尚未在宿主兑现。

## 核数与证据边界

SQL 取原料库存表最大快照日，按原料 ID 关联当前标准成本，再按类别 ID 关联类别名称，按类别与快照日分组，以期末数量乘当前标准成本后求和并保留两位。2026-11-07 的 5 行结果完整。逐行核对 data-agent 已有独立核算文件 `data/qa/decision-a2ced0f4/reference.json` 第一组的日期、类别、金额与最终回答一致，合计 44,244,424.70 元。未建立覆盖两次运行的同一数据库事务快照。

正式语义回执为 consistent，但 coverage.query 为 unverified，coverage.question 为 not_assessed。保存的 calculation_checks 对 material_inventory_value 给出 review_required，没有自动证明投影表达式和业务粒度。实际 SQL 与所选数量乘标准成本公式相符，结果与参考核算一致。保留自动校验缺口，不能把运行完成等同于正式指标认证。

## 回归与迁移

原样 npm test 共 599 项，596 通过，3 项失败。两份原测试在旧包隔离副本运行 16/16 通过。mcp-contract-progress 原用例要求 after_correction 后继续发相同 SQL，迁移副本改用变更过的查询并核实请求键变化。mcp-tool-output-protocol 在两种布局下均强制访问结构化 entries[0]。移交不完整时应核对 partial_without_coverage、原生历史和恢复回执。两份测试的隔离副本 16/16 通过。将这两份副本替换到本次验证命令后全量 599/599 通过。迁移建议保存在验证目录的 integration-tests.patch，已做 git apply --check，未写入原测试。原工作树直接运行 npm test 仍有这三项失败。
