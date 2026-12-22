# run-02 连续会话验收诊断

2026-12-21。状态：诊断与测试器修正完成；运行时缺陷未在本次修改中修复，19 轮验收尚未完成。

## 1. 实际结果

测试会话：`ae9be21c-5728-4a29-9d96-b66c318cf914`。模型：`model-f582817d`。

原始结果保存在 [report.json](../verification/conversation-replay/run-02/report.json)，本次没有覆写其判定，也没有重放模型或业务动作。已结束前 10 轮，第 11 轮在 Planner 发出用户等待请求后停止，第 12—19 轮未执行。

前 10 轮合计 84 次模型请求、5 次 Resolver 修正、3 次工具失败；累计输入 4,221,601 tokens，输出 77,772 tokens，供应商报告缓存读入 1,891,328 tokens。从开始到第 11 轮等待约 709 秒。这些数字不包含第 11 轮模型请求，不能据此宣称全流程性能或成功率。

原报告只有第 1、6 轮顺畅；第 7 轮关键统计通过但出现一次工具失败。文件轮的多项失败具有同一发布 / 查询根因，不能直接当成多项独立内容错误。

## 2. 已区分的失败

| 轮次 | 证据与复核 | 判断 |
| --- | --- | --- |
| 2 自驾路线 | 原检查把多个方案的段落求和为 5031，且没有识别标题内总里程。按独立方案重算，兰州 7 段共 2187、声称总计 1995；敦煌 8 段共 2844、声称总里程 3084 | 检查器诊断有错，业务算术也确实不一致；不能将本轮改判通过 |
| 3 路线图 | 两次 Resolver 拒绝都指向 `requiredCapabilityReferences[0]`：将目录推荐方法写成用户强制方法。Run 为 `PLANNING_ERROR`，无 SVG | 真实解析 / 修正不收敛；不是文件下载失败 |
| 4 游戏 HTML | [终态证据](../verification/conversation-replay/run-02/04/evidence.json)中有已注册、已提交的 final HTML；原下载列表为空。本地对应版本内容可读，自包含检查无外部资源 | 正式状态与产物列表呈现不一致；未下载不证明正文缺失 |
| 5 游戏 PPTX | [证据](../verification/conversation-replay/run-02/05/evidence.json)中选择的是上一轮聊天结果 `prior_result`。PPTX 被标成 process，实际文件 12 页，8 项人物 / 结局 / 道具关键文本均存在 | 跨轮输入选择与正式发布投影有缺陷；原报告的 8 项文字缺失由未取得文件级联产生，不是已证实的正文缺失 |
| 7 绩效分析 | 175 条记录、172 条有效得分，总均值和四组均值与原始工作簿的独立计算一致；存在一次工具失败 | 关键数字检查通过，过程不顺畅；未据此核准所有因果解释 |
| 8 绩效 DOCX | [证据](../verification/conversation-replay/run-02/08/evidence.json)中正式交付绑定存在，注册描述却仍为 process。本地同名文件可读，独立复核总均值、四组均值和记录数均通过 | 未下载导致原报告统计项级联失败；不能据此断言报告数值错误，也不能绕过正式发布检查判成功 |
| 9 绩效 HTML | [证据](../verification/conversation-replay/run-02/09/evidence.json)选择 `prior_result`，注册文件仍为 process；本地文件自包含检查和关键统计通过 | 输入承接和发布投影失败，未证明正文统计错误 |
| 10 AI Word | [正式下载](../verification/conversation-replay/run-02/10/1-人工智能发展趋势分析报告.docx)成功；重新按唯一正文计数仍为 1202，超过脚本对“约 800 字”的 600—1100 范围；外部搜索有一次配额失败 | 本轮确有篇幅偏离，未将搜索失败虚构为成功取证 |
| 11 原文改 HTML | 上一轮 DOCX 已正式存在，但 Resolver 选中其聊天结果 `rr_a203d341-8cc3-4c8b-b657-67ed350e07f1`，`inputMode=prior_result`、`evidenceStrategy=none`，没有选中文件。Planner 随后以缺报告原文进入 HIL | 真实输入承接失败；技术缺口被转给用户，不能算正常澄清 |

## 3. 正式产物在历史呈现处失去发布状态

已只读核对第 4、8 轮 CanonicalRunState：terminal 为 completed，目标为 accepted，claims 和 artifactBinding 中有路径、SHA256、字节数及注册回执。正式交付事实存在，不是只写了“已生成文件”的聊天文本。

当前来源链：

1. `ArtifactRegistrationService` 注册不可变字节时，描述默认 role 为 process；注册本身不等于正式发布。
2. `RuntimeArtifactQueryService.list` 从 CanonicalRunState 的正式 accepted claim，按相同路径、SHA256 和字节数投影 final / committed。此处能得到正确的终态结果。
3. `historyUpdates('registered_artifacts', ...)` 将注册时描述送入历史。CanonicalRunState 后来的正式交付不属于当前历史更新允许列表。
4. `RuntimeHistoryView.processArtifacts` 优先使用已经存在的历史描述；相同 ID 的 live 正式投影被排除。
5. 因此早期 process 描述会在归档后盖过正确的终态投影。一次状态查询可以先看到 final，稍后的列表查询却返回 process；不同轮次观察到的表现受归档时机影响。

相关源码：[注册](../packages/agentloop/src/runtime/artifact-registration.ts)、[正式查询投影](../packages/agentloop/src/runtime/runtime-artifact-query-service.ts)、[历史生产](../packages/agentloop/src/storage/runtime-history.ts)、[历史视图](../packages/agentloop/src/storage/runtime-history-view.ts)。

修复必须让历史拥有者消费正式发布事实，保持字节、版本、权限和归档读取完整。不能让测试脚本直接把 process 文件提升为 final，也不能用当前工作区同名文件代替正式版本。真实版本矛盾和 archive conflict 仍必须报告。

## 4. 本次已修正的测试器问题

修改限于自动化测试脚本及其回归：

* 路线按独立方案、独立分段表与对应总里程核算，识别 Markdown 强调和表内总计，不把备选方案或总计行重复相加。无法确定时明确未验证，不输出 NaN 充当业务事实。
* 保存原始 artifact catalog，核对终态快照中的正式文件是否在目录中缺失、降为 process 或改变版本。目录矛盾本身判失败，不静默采用另一入口来掩盖问题。
* 请求文件但文件列表为空时，正式产物检查不再因 `every([])` 而通过。
* 文件无法正式取得时，正文检查明确标为 blocked，不再级联声称所有人物 / 统计数字都缺失。
* DOCX 的正文和表格行分别返回，字数统计不重复计算表格正文；统计关联检查可以显式读取表格行。
* HIL 停止时额外保存当前 Run、等待请求和正式事件，方便离线诊断。原 HIL 不自动回答。

`npm run test:conversation:replay --workspace agentloop-multi-runtime`：15 项通过。已用本次保存的路线文本与实际文件离线复核上述诊断；这不是新的真实模型连续验收，也未重新标记原 Run。

## 5. 后续优先级

1. 修复正式发布到历史 / 列表 / 下载 / 后续候选视图的同版本传播，验证归档前后和跨 Host 消费一致。
2. 修复 Resolver 对方法角色及历史文件选择的表达与定点修正；输入已经选定后，由 Runtime 准备精确来源，Planner 消费正式绑定，不重新猜测。
3. 对“已有正式文件但缺内部精确输入”的情况回传来源准备 / 绑定责任方；只有真实用户取舍才进入 HIL。
4. 分别处理路线内容算术和报告篇幅约束；模块化或文件存在不能替代这些业务验收。
5. 在候选包、实际宿主消费及重开检查后，再执行新的 19 轮连续验收。旧会话及失败证据保留，不通过补答原 HIL、清除失败或重复提交旧动作制造通过记录。

第 11 轮仍保留请求 `fbdf64a0-e52d-4411-8432-1b93b64dbfa3`。直接 `--resume` 只会再次观察该等待，不会自动修复来源承接。
