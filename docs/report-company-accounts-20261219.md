# Report Agent 账套主数据改造与本地切换记录

2026-12-19，适用于 Multi Runtime 的 Report Agent 和同级目录 shared-mcp 中的两个独立服务。

## 职责与数据范围

| 用户任务 | 服务及操作 | 消费条件 |
| --- | --- | --- |
| 按名称找账套 | 主数据 `baowu_search_company_accounts` | 按期间返回至多五条候选，重名或身份不确定时澄清。 |
| 已知代码查资料 | 主数据 `baowu_get_company_accounts` | 核对期间、代码、名称及本位币。未找到代码与业务明细为空分别处理。 |
| 导出全部或地区清单 | 主数据 `baowu_list_company_accounts` 和 `company-accounts-export` | 读取同一版本的连续页，核对范围、偏移、数量和来源后生成一份 XLSX。 |
| 生成预付报告 | 正式账套资料及 Report Data `YFZK_RPT01` | 传入已物化、已确认的同月账套 Result 时只准备业务明细。缺少资料时按代码补齐。 |
| 禁入报告 | Report Data `JR_RPT01`、`JR_RPT02` 及附件 | `JR_RPT03` 继续保留。其公司清单可能只有管理合并编码，与报支代码不等价。 |

主数据使用既有 `YFZK_RPT02` 的集团外、expireMonthNum=1 口径。“全部”指该期间该接口的全量结果。地区精确匹配共享中心分部名称。`source.directoryRowCount` 是来源总数，`matchCount` 是筛选总数，`returnedCount` 对应实际返回的 `matches`。预付脚本只按已确认的代码读取精确资料，不依据排名确定公司。

Host 在执行请求中按用户、Run、授权配置印记和动态请求头生成不透明作用域。服务在同一作用域和月份合并并发查询，复用成功目录五分钟。每次调用和分页仍核验授权。跨作用域、过期、进程重启后不能沿用游标。目录版本来自本次获取快照，不能据此推断上游五分钟内没有变更。未提供作用域的独立请求不共享查询。

## 迁移与切换

- 数据服务白名单和 schema 移除 `YFZK_RPT02`，主数据服务改用 `baowu.mainData.companyAccounts/v2`。历史 Action、Result 和失败记录保持原样。旧搜索结果不充当 v2 正式账套输入。
- 在 Multi Runtime 应用目录运行 `node scripts/migrate-report-account-operations.mjs` 可只读预览。空闲后协调切换服务，使用 `--apply` 更新已绑定目录的操作声明。重新打包并装配 Host，目录注册后用 `--enable-export` 增补导出 Skill。迁移采用既有管理服务和 revision 检查，保留凭据、地址和其他服务。
- 本地切换前核对 Router 任务、派发和三个 Redis 状态域，均无运行或排队任务。通用 Host 01 因已取消 Run `df267ce7`、`7e4f6bef` 仍留有 open 提问而无法正常退出。确认无执行、恢复和未消费检查点后单独强制结束该空闲进程。没有修改历史提问，后续重启仍可能受其影响。
- 本地管理配置 revision 13 → 14，已启用第五个业务 Skill。两个 Report Host 和两个 General Host 均加载 2 个 MCP，跳过 0 个。Router、Web、四个 Host 健康检查均为 200。两服务发现共 5 个工具，Report Data schema 无旧操作。部署清单 `6594562a51cac780fe8f079fc10154f95295c648a051eb37879ffe629470aa04` 中 179 个文件与源码逐个一致。

## 验证与边界

- 两个 shared-mcp 目录分别执行 `node --test`，主数据 10 项、Report Data 12 项通过。覆盖 411 条跨页、过期、并发、作用域隔离、缺失代码及旧操作拒绝。
- Multi Runtime 的 `npm run typecheck` 通过。`node --test tests/report-*.test.* tests/platform-integrations.test.ts tests/local-report-hosts.test.mjs` 通过 32 项，旧目录 Skill 的历史草案回放跳过 1 项。`data/report-runtime-python/bin/python -B tests/report_mcp_client_test.py` 通过 16 项。相关规划测试按当前四个控制工具和 select_skills 契约对齐，保留业务工具范围与撤权核验。
- `node scripts/verify-report-data-mcp.ts` 使用合成数据和脚本模型，经过实际打包、两个原生 MCP、正式结果物化和沙箱，验证预付 DOCX、禁入三份 DOCX、企业和 HR HTML。预付和 Excel 各完成隔离 Runtime Run 与自动登记。独立读取导出工作簿逐项核对 189 行、5 列。已物化的搜索结果可直接用于预付，补查仅含 `YFZK_RPT01`。撤权后未触达上游。
- 真实 202610 目录只读测试返回 189 个不同代码，均有本位币，涉及 10 个分部。切换后通过当前注册和原生工具复核全量 189、名称候选 4、精确 1、地区 20，四次共享同一版本与请求标识。没有向外部模型提交真实数据。
- 自动审批拒绝了真实模型调用，因供应商目的地尚未核实，请求将包含内部指令和工具契约。没有验证真实模型首次选择、真实业务报告全部生成、耗时或 Token 收益。没有重放旧任务或发布到其他环境。
