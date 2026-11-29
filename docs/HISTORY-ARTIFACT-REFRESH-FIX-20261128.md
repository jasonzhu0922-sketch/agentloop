# 历史产物刷新丢失修复与验收（2026-11-28）

## 修复合同

历史读取必须保留已归档产物的身份、交付状态与不可变内容定位。步骤回执是文件引用，不能覆盖归档描述，也不能根据字段数量、查询顺序或模型判断升级为 final。修复位于内核 SQL 历史重建边界，无前端、最终产物过滤或浏览器缓存改动。

## 实现

- `packages/agentloop/src/storage/runtime-history.ts`：`getRun()` 使用 `reconstructHistoryArtifacts()` 取代后写覆盖的 Map。读取当前 owner 的 Run 后，通过所属 Run/Plan 解析旧的空 owner 子记录，排除显式异主和其他 Run 的子记录。
- `packages/agentloop/src/storage/history-artifacts.ts`：Run 级 `artifacts`、空 plan_id、`storageKind=archive` 且必需字段有效的记录才是归档描述；新步骤引用写入 `artifact_references`，旧版混存在 `artifacts` 的步骤引用继续兼容。
- 按完整 path 与 sha256 分组，去重使用 kind、object_id、归属和完整 payload，结果与 SQL 返回/拼接顺序无关。不同目录下同名文件和不同哈希版本分别保留。引用独立返回 `artifactReferences`，不拼接进归档描述。
- 完整归档描述相互矛盾：返回 `archive_conflict`，该组不作为可读取归档产物返回。无效描述：`invalid_archive`。引用与归档的身份、大小、哈希或交付声明矛盾：`reference_conflict`，保留归档原文和独立引用供诊断。角色不推导、不提升。
- 相同 id 对应多个归档版本：保留版本并返回 `ambiguous_id`；`RuntimeHistoryView.readProcessArtifact()` 返回 409，避免按返回顺序下载错误版本。
- `RuntimeRecordMaintenance` 发布归档记录的 objectId 增加 sha256，避免同 producer id 的后续版本覆盖旧的归档版本。

## 回归证据

真实 SQLite SQL + `SqlRuntimeHistoryStore` + `RuntimeHistoryView` + `FileRuntimeArchiveStore`，不只模拟完整 ProcessArtifact。

| 检查 | 结果 |
| --- | --- |
| 记录写入顺序与实际 SELECT 结果正反序、重复读取、延迟回执 | 通过 |
| 多文件、不同目录同名、不同哈希版本、异主 Plan/产物隔离 | 通过 |
| 身份/大小/角色/归档定位冲突、哈希与 id 歧义、无效交付状态 | 通过 |
| 同 object_id 的不同记录类型、伪装归档的步骤引用 | 通过 |
| 关闭并重新打开 SQL store，无运行态、无 live service、无 workspace | 列表、会话、预览、字节读取通过 |
| 归档字节损坏 | 明确 checksum mismatch |
| 真实 Redis outbox → SQL、维护器重启后的多哈希归档保留 | 通过 |

最终针对性测试：内核源码 27 项、Redis/历史与归档集成 10 项、data-agent 17 项、原复现合法哈希版本 1 项，合计 **55 项通过**。内核 build 与 data-agent typecheck 通过。未声称已运行整个仓库全套测试。

原复现文件使用占位 `sha256: 'hash'`，被严格归档校验拒绝，原样测试预期失败。保留原文件不改；另存相同复现流程、仅改成合法 64 位哈希和显式安装包 import 的副本，测试通过：`outputs/history-artifact-refresh-20261128/history-artifacts.valid-hash.repro.ts`。正式内核回归还使用真实字节计算出的 SHA-256。

最初受限环境运行 Redis 集成测试发生 Node 26 原生断言退出；经允许的本地执行后，相关集成测试通过。打包首次触及受限 npm 缓存失败，改用任务专用 `/private/tmp/agentloop-npm-cache` 完成，未更改全局 npm 权限。

## 实际 Run 验收

- Run：`e8e6fcdd-4adf-40fd-9464-1c594fb46f27`
- Plan：`3f7756b7-87ac-40ca-bc85-58331e00bac7`
- Conversation：`0760d160-0128-4c31-a2b0-6998602381af`
- owner：`data-agent-user:admin:scenario:demo`
- 文件：`warehouse_finished_goods_inventory_pie.png`
- artifact id：`e3346c53f7dd3cb73cdf44bba46255f8fabc0888ba4ff2a41695ef848c889a24`
- 结果：`role=final`、`storageKind=archive`、身份与归档定位保留，冲突为空。
- 实际部署 SQL 历史 + 实际归档文件读取：使用空执行记录和无 live service 的 RuntimeHistoryView，读取/预览成功，不读取当前 workspace。未删除或移动用户的工作区、Redis 或历史数据。
- 最终进程页面：打开指定会话 → 刷新 → 点击“新对话”再重新打开原会话，最终产物均显示 1 个文件。
- 图片预览：浏览器图像 `complete=true`，`naturalWidth=1446`、`naturalHeight=1024`。
- 最终进程浏览器实际下载：`/Users/zhujun/Downloads/warehouse_finished_goods_inventory_pie (1).png`，86,170 字节。
- SQL 描述、归档读取、浏览器下载三者 SHA-256 相同：

```text
b792fd300f6948a1a37f3d2d109e3dfb0851cc500e85a25232a9e0b1677edc80
```

## build、安装与运行态分开记录

1. 源码：上述针对性测试与 `npm run build --workspace @zhujun/agentloop` 成功。
2. 包：`zhujun-agentloop-0.1.0-history-artifacts-428c2b65b2d5.tgz`。
3. 包 SHA-256：`428c2b65b2d52828fb761a29ebdf5b1675b8aba3440b8c986f036560e5deb20f`。
4. 包 SHA-512 integrity：`sha512-Tszls8d8KtYK9Y25ccWUrJb9ma0Ycnz6Ey85ml0uFee1/XqanBQoUyIRfoaHBeabCcS5X1HTpLRCOYqSf9g2jw==`。
5. data-agent：`package.json` 与 `package-lock.json` 锁定 `file:vendor/zhujun-agentloop-0.1.0-history-artifacts-428c2b65b2d5.tgz`；离线安装成功。四个变更模块的 dist 与安装内容 SHA-256 相同。
6. 旧进程：安装不会使已运行 Node 自动重载；保存的旧 HTTP 响应仍缺少 PNG 的 id/role。
7. 最终进程：重启前查询所有场景的活动 Run 数为 0，优雅退出旧监听进程后启动。最终 PID **727**，启动时间 **2026-11-28 21:52:05 Asia/Shanghai**，监听 `127.0.0.1:8810`。实际 HTTP 返回完整 final，且完成以上页面刷新、预览、下载验收。PID 为验收时快照。

## 证据位置与范围

`outputs/history-artifact-refresh-20261128/` 内含 source-tests.txt、integration-tests.txt、build.txt、pack.json、real-run-source.json、live-before.json、live-after.json、live-final.json 和 process.json。页面操作结果与下载路径记录于本次工具调用。

保留已有未提交修改。没有提交、推送或生产发布。本次仅更新本地 data-agent 的内核依赖与本地服务，未修改其前端。
