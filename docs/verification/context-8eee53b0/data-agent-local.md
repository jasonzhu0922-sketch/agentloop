# data-agent 本机内核升级与 SQL 证据适配

本记录补充[内核设计和原始分析](../../context-lifecycle-8eee53b0.md)。范围为本机单包安装、宿主映射与离线验证。没有重放生产数据，没有外部模型请求或发布。

## 安装与运行状态

- AgentLoop 基线 a816fb9c，含未提交的生命周期修改。隔离编译并对照源目录。交付工作目录为 AgentLoop 下的 outputs/data-agent-8eee53b0-FNqQ5P，含 original、baseline、kernel.patch 和测试日志，属于本机临时文件。kernel.patch 的 SHA-256 为 2e1e260470b527d97b288b0222cfa044e8349cc30a43dd8367808c87942ad775。
- data-agent 基线 ee56f977。按 README 单包方式离线安装，npm 报告仅变更一个包。原包 908146777c48 保留。新包 vendor/zhujun-agentloop-0.1.0-fd1638301aa5.tgz 的 SHA-256 为 fd1638301aa5085642fa4cf32f346cd644342f90f260704b88d424bfae4dc6d7。版本号仍为 0.1.0。锁文件只更新路径和 integrity，SHA-512 校验通过。Planner 和 Resolver 共用该包。实际 dist 与隔离编译产物逐文件一致。
- 执行器预检通过。确认本机 Redis 的 running Run 和批次均为 0 后正常停止启动器，沿用 npm start。服务 PID 从 51225 变为 98190，工作目录为本机 data-agent，隔离执行器就绪，127.0.0.1 的 8810 端口根路径返回 303，登录页返回 200。复查了包路径和文件，进程没有单独报告加载字节摘要。
- 未修改运行设置。当前配置下 DATA_AGENT_DOMAIN_RESULT_HANDOFF 未开启。精确分页路径独立生效。下述 SQL 映射已安装，仅在原有开关开启的测试中验证。发现及准备的 decisionUses、后继 replaces 和投影 replacedContextSourceIds 尚未接入。不能断言生产案例 8eee53b0 能正常定稿、核验及发布。

## 宿主兼容性

新包直接安装后 npm test 为 603/604。旧包隔离复测同组 6/6。原用例只提供行值，缺少生产者要求的完整 dataset、result_scope、dataset_complete 和 domain_outcome 的对应映射，模拟网关还缺少正式状态。新内核因此保留 SQL 原生回执，触发用例的退出断言。即使补上测试状态而不改映射，仍能复现。

[宿主 provider](../../../../data-agent/src/domain-context.ts) 从当前执行视图选出可内联行值，按 owner、会话、Run、Plan、Step、意图和版本向 RuntimeResultRepository.readAuthorized 请求成功生产者的正式 Result。[投影](../../../../data-agent/src/domain-context-view.ts) 核对来源、内容摘要、选择集合、场景、状态、完整性及列和行一致性，用完整 dataset 替换该条的 values 视图，并携带 resultScope、datasetComplete、domainOutcome。成功时 values 使用原始数据集字段 row_count，业务完成度仍独立核验。保留 8000 字符正文与 16000 字符投影上限。缺项或不适用时行值仍是部分证明，内核不能据此释放原生交换。未改工具生产者、Skill、模型提示、业务选择或校验逻辑。

[固定月份集成用例](../../../../data-agent/tests/pending-temporal-integration.test.ts) 使用已有 MCP 测试替身。完整映射退出 SQL 原生回执，缺状态、状态过长、另一场景均保留。四组各 5 次模型适配器调用、4 次工具、1 次实际模拟 SQL 执行，均核对正式版本和期间。隔离同组 9/9，真实本地宿主 npm run typecheck 和 npm test 通过，607/607，0 跳过，28.76 秒。git diff --check 通过。

## 同输入离线对照

隔离副本给三组同样的完整合成网关回执。以下为脚本模型收到的 ModelInvocation 的 JSON 序列化 UTF-8 字节，含内部重复字段。没有供应商发送体、usage、缓存或真实模型收益数据。各组可见工具名和顺序一致，首轮 1 个，执行各轮 26 个，工具定义分别为 21477、71637 字节。前四轮完整调用大小相同，依次为 78693、213013、252197、270902。末轮也是峰值，系统规则 16841 字节。领域段已计入 Runtime，不能再次相加。

|组合|末轮原生 SQL|消息|Runtime|其中领域段|末轮完整调用|五轮合计|结果|
|---|---|---:|---:|---:|---:|---:|---|
|旧包和旧投影|退出|13565|60764|8847|281709|1096514|通过，468 ms|
|新包和旧投影|保留|25617|59545|8847|289750|1104555|退出断言失败，用例 824 ms|
|新包和新投影|退出|13565|61551|9119|283978|1098783|通过，491 ms|

与旧包相比，四项映射带来更多可核验信息，末轮完整调用增加 2269 字节。与只换新包相比，消息减少 12052 字节，末轮完整调用减少 5772 字节。单次耗时仅作记录。

a2ced0f4 的 scripts/replay-page-coverage.mjs --require-transfer 在升级前后输出 7 行完全相同，SHA-256 为 51582d32f8543bdff875407fb419894004db23025f4bd067fbb986f7dc564cd4。seq 365 仍承接 167、212 两页，原生 203257 字符、216789 字节。该回放只检验既有分页路径。
