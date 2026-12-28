# 本地 Report 源码启动的 release_immutable 修复（2026-12-27）

## 问题与正式依据

用户通过 start:local 启动时，Router 在 registerPlatformConfig → registerRelease 失败，报 release_immutable。

只读核对当前 PostgreSQL 与用户配置后确认，report-headless-20261213-r1 的 module、skills、packagedAt 不同；另外两个历史 release 与配置一致。历史本地刷新路径曾允许在固定 releaseId 下更新包，而当前路径重新恢复不可变发布校验。本地源码启动虽已生成新 release/deployment，临时平台配置仍携带原始打包模板，因而在登记新版本之前，先用过期模板注册历史 ID 并触发冲突。

## 修复归属

修改 scripts/local-report-hosts.mjs 的临时配置装配：

- 本轮源码 Host 对应的原 release 是打包模板，不再作为历史发布提交。
- 同时移除临时配置中指向该模板 ID 的旧部署项，initialActive 映射到本轮新 release；本轮新 release/deployment 和固定 Host 的配置继续登记。
- 原始平台/Host 文件、数据库历史 release/deployment、Skill 目录、Run 事实均保留。registerRelease 的不可变校验继续执行；固定版本的真实冲突仍明确拒绝。
- 未修改 AgentRegistry、内核 API 或下游应用协议。

这里只改变本地源码刷新的本轮注册集合，不删除或改写数据库中的历史对象，也不通过忽略异常或放宽 release 校验启动。

## 验证

17 项本地启动、平台发布/授权和 Skill inventory 回归通过，Multi Runtime 整体类型检查通过。新增回归重现“数据库已登记不同包摘要、模板仍保留旧摘要”的路径，确认生成配置可重复注册、历史发布/部署/Skill 目录保持不变、旧模板直接注册仍报 release_immutable。

按用户当前 .env 和正式 PostgreSQL 配置实际执行 npm run start:local：
- Router 8788、Web 5174、两个通用 Host 和两个 Report Host 已启动，healthz / 页面返回 HTTP 200。
- 当前 Report release 为 report-headless-e7ac6089742552ba-my5jnic2，正式目录登记 15 项 Skill。
- 启动后只读核对原 report-headless-20261213-r1 的正式包摘要保持不变。
- 首次两个 Report Host 并发登记同一 Skill 目录时出现一次唯一键冲突，现有心跳重试后目录登记成功，随后观察未重复报错。本轮未改动该并发登记协议。
- 服务保持运行；未创建真实模型 Run 或进行报告业务验收。

## 影响边界

本次仅修复 Multi Runtime 本地源码启动配置及其回归。固定发布、不变量校验与平台受管 Skill 绑定保留既有职责。Desktop、data-agent 和生产部署未在此轮修改。
