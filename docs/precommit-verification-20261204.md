# 提交前复核（2026-12-04）

本次提交汇总当前工作区的产物登记、请求与观察身份治理、Result 精确值投影、恢复 Step/Result 交接、内联图表及配套应用适配。包含相关源码、回归测试、示例、设计和已有验证记录。

## 兼容范围

- 公共导出新增登记与观察契约；Skill manifest v2 及历史 Result/Run 保留读取与执行入口，v3 提供生产者观察声明。
- 登记产物以可选 registration 元数据表达可访问的不可变快照；Local Runtime 和 Multi Runtime 接入归档存储，Desktop 与 Web 消费该元数据并兼容旧 final 产物。
- 观察身份未知时保留独立原文、Result 和效果，不从普通 payload 猜测可信身份；观察归并不产生授权或效果重放许可。
- 运行状态、评估引用、历史存储和恢复交接使用相应的契约回归覆盖。

## 本次实际执行

| 检查 | 结果 |
| --- | --- |
| npm run build（全部工作区构建入口） | 通过 |
| 12 个内核专项测试文件 | 149 项通过 |
| Desktop conversation、Multi Runtime partial-result、预览 markdown-chart | 46 项通过 |
| Multi Runtime 正式契约入口 | 18 项通过 |
| 源码、测试、示例和文档的 Git 空白检查 | 通过 |

内核专项包含 artifact-registration、artifact-assessment-references、context-observation-identity、json-read-preservation、inline-chart-contract、recovery-result-handoff、recovery-step-identity、result-value-projection、file-read-protocol、runtime-history、runtime-records-contract、runtime-result-contract。

首轮受限执行中，两个历史存储测试文件触发 Node 26 原生 async-id 断言，Multi Runtime 本机资源测试失败；在沙箱外复跑分别 67/67 和 18/18 通过，其余内核专项 82/82 通过。

已有验证目录保留原始日志、校验和与当时的验证边界；原始日志及补丁快照中的行尾空白未改写。既有全量测试记录包含失败，本次未重新运行完整内核套件，不能据此宣称全量通过。

本次未重新执行 Data Agent、HR Agent、Report Agent 的真实业务 Run；各自此前验证阶段见相关交付文档。本次没有安装应用、重启服务、访问业务数据库、推送或部署。本地配置副本、压缩包与临时会话文件不纳入提交。
