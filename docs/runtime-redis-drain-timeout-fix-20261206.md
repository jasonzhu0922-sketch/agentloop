# Runtime Redis 超时后 drain 无法恢复修复

## 结论与证据

用户日志中的 `Runtime drain check failed` 来自 Host 收到退出信号后的 `runtime.canRetire()` 检查。该检查通过 `HostDispatchStore.ownedRunIds()` 读取 Redis，再检查 Run 状态、HIL、恢复状态和未消费 checkpoint。

原 `RuntimeRedisClient.fail()` 永久保存第一次错误并销毁 socket；后续 `open()` 和 `command()` 直接抛出保存的错误。因此一次超时足以使同一客户端的所有后续 drain、状态读取和回执对账永久失败。重复日志不能证明 Redis 每次都发生了新的超时。

新增传输测试在修改前复现了超时后不能恢复、断连后不能恢复，以及认证失败后错误复用连接。已有本地 `local-platform-stack.log` 未包含用户提供的这组超时，不能据此确定首次超时的基础设施原因。

## 修复及兼容契约

- 每代 socket 独立持有响应缓冲区、待处理命令、初始化 Promise 和错误状态；失败只淘汰该代连接，其迟到事件不影响新连接。
- 失败连接的所有待处理命令继续报错。后续命令按需建立新连接；不自动重放失败的读写命令，也不重复执行事务回调。
- 新连接完成 TLS／TCP 连接、AUTH 和 SELECT 后，才允许应用命令使用；认证或选库失败则丢弃该连接。
- 显式 `close()` 仍永久关闭客户端。普通 Redis 命令错误不关闭健康连接。
- `RuntimeRedisPort`、导出、构造参数、5 秒默认超时、错误文本及队列上限保持不变。Redis 数据格式、事务回执、状态及 drain 退出条件保持不变；无数据迁移，也未调整 Prompt、工具或事件协议。

影响调用方包括 Multi Runtime 的 Host、Redis history outbox、旧 journal、Local Runtime／Desktop，以及通过 `openRuntimeState` 使用 Redis 的 Data、Report、HR Agent。自定义注入的 Redis port 不受本客户端实现修改影响。

## 验证

共 83 项相关测试通过：

- 内核传输、原生 records、旧 state connection、Redis event journal：79 项。真实临时 Redis 与 TCP 代理丢弃提交响应，验证超时后新连接读回执、提交仅一次、事务回调仅一次；同时覆盖并发、HIL 重开、AOF 重启、旧数据迁移、序列及回滚。
- Host factory、Redis drain 和 Local Runtime 消费路径：4 项。实际 Host dispatch 和 RunService 配合固定测试模型完成 Run；drain 读超时后恢复，未消费 checkpoint 仍阻止退出，已接受 dispatch 保持身份，拒绝新 dispatch，消费 checkpoint 后可退出。Local Runtime 验证 SQLite／Redis 切换、重开及 Memory 证据。
- 内核构建、Multi Runtime 类型检查、Local Runtime 构建及 Desktop 构建通过。
- Report、HR 使用临时 TypeScript 配置绑定本次内核声明，类型检查通过；未修改其安装或服务。
- Data 使用本次声明和其现有安装分别检查，均在 `src/agent.ts:193` 因既有 `modelStreamRetries` 参数不在当前内核类型中而失败；该项需单独处理，本次未改动相关接口。

复现入口：`node --test packages/agentloop/tests/runtime-redis-client.test.ts packages/agentloop/tests/runtime-records-contract.test.ts packages/agentloop/tests/runtime-state-connection.test.ts packages/agentloop/tests/redis-run-event-journal.test.ts apps/agentloop-multi-runtime/tests/runtime-redis-drain.test.ts apps/agentloop-multi-runtime/tests/agent-runtime-factory.test.ts packages/agentloop-local-runtime/tests/runtime-state.test.ts`。需要本机 TCP 监听权限和 `redis-server`。

验证边界：Host drain 测试主动停止 history worker 和 maintenance，以确定性注入 drain 响应丢失；没有验证远程 PostgreSQL／TiDB history 投影。未验证 TLS 服务端、真实供应商模型、Desktop GUI、Data／Report／HR 的业务流程或运行中 general-01／02 的恢复。未发布、推送或重启服务；运行中的旧客户端仍需加载修复后才具备恢复能力。
