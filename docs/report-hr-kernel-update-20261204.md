# Report Agent / HR Agent 内核更新（2026-12-04）

已将 AgentLoop 当前工作区内核构建、打包并安装到 `/Users/zhujun/coding/report-agent` 和 `/Users/zhujun/coding/hr-agent`。本次不修改内核源码，不发布 npm registry；未提交或推送代码，保留项目原有未提交改动。

## 安装身份与更新入口

- 原依赖：`zhujun-agentloop-0.1.0-history-sql-admission-39ff3924957e.tgz`。
- 新依赖：`file:vendor/zhujun-agentloop-0.1.0-local-3e5fbac6f225.tgz`。
- SHA256：`3e5fbac6f2258ce5c82d5cf364e330aba6d9fb51bab632072d5cccdf0c950a30`。
- 两个项目的 `package.json`、锁文件和已安装依赖一致；安装后的全部 dist 文件与本次内核构建逐字节一致。
- 版本仍为 `0.1.0`，用包内容摘要识别此次构建；来源包含当前工作区已有未提交内核改动。

两个项目均增加 `scripts/update-agentloop-kernel.mjs`，参考 data-agent 的实现。分别在项目目录执行：

```sh
npm run update:agentloop
# 非同级检出目录时传入内核源码位置：
npm run update:agentloop -- /path/to/agentloop
```

默认从同级 `../agentloop` 构建，将带摘要的包复制到本项目 vendor，再通过 npm 更新依赖、锁文件和安装内容。可用 `AGENTLOOP_KERNEL_LABEL` 指定文件标签。现有运行进程仍需正常重启才能加载新包。

## 兼容性检查

消费链为应用 `createReportAgent` / `createHrAgent` → RunService / SkillService → 本地 Python 执行器 → 登记产物与历史存储 → HTTP 文件列表、授权下载和 ZIP 组装。

检查范围包含公共导出与类型、artifactArchiveStore、现有 Skill manifest 与工具协议、人工确认、幂等、Run 重开、历史产物、事件和下载。升级前两个应用都因旧包缺少 artifactArchiveStore 而类型检查失败；升级后均通过。

最新内核的登记快照可以保持 `role=process`，通过 `registration.status=registered` 表示可访问文件。两个应用已有 UI 和 ZIP 组装支持此契约；本次同步了旧验收脚本的文件筛选条件，继续兼容旧 `role=final` 文件：

- report-agent：`scripts/verify-kernel-update.ts`、`scripts/live-smoke.ts`。
- hr-agent：`scripts/live-smoke.ts`、`scripts/live-remaining-smoke.ts`、`scripts/live-source-smoke.ts`、`scripts/verify-hil.ts`。

## 实际验证

| 检查 | 结果 |
| --- | --- |
| 内核构建 | 通过 |
| 两应用 update:agentloop 实际执行及安装摘要 | 通过，同一包 |
| 两应用 typecheck | 通过 |
| 内核登记、评估引用、观察身份、恢复 Step 身份、原生历史、内联图表 | 56/56 通过 |
| report-agent npm test | 79 通过，2 跳过，0 失败 |
| report-agent Python 报告执行器 | 34/34 通过 |
| hr-agent npm test | 22/22 通过 |
| hr-agent Python / Skill 测试 | 264 通过，另 9 子测试通过 |
| 六个同步后的验收脚本语法检查 | 通过 |
| 真实模型 HTML / Word Run 的重开、文件内容、认证 HTTP 下载、ZIP 字节一致性 | 两应用通过；匿名下载均 401 |

真实模型验收使用当前应用模型配置、应用工厂、已安装内核和真实 Python 执行器。业务源限定合成 fixture / 用户给定测试维度；隔离 SQLite、文件和认证服务位于 `/tmp/agentloop-consumer-update-20261204/`，没有使用现有业务 Run 或生产个人数据。

- Report Agent：Run `d01febc8-23bc-45bb-81e1-299318c36dff` completed，HTML 13,399 字节；HR 三指标合成业务源。
- HR Agent：Run `03bccf1e-025c-469b-8439-560c70dc75a2` completed，DOCX 38,054 字节；已确认的合成面试维度。
- 两个真实 Run 均有 `terminal.delivery_committed` 和已登记不可变快照；从新应用实例重开后，实际 HTTP 下载与 ZIP 内容逐字节等于快照。
- 首轮旧 smoke 断言因只认 final 误报；已定位并同步上述契约，独立交付检查脚本实际通过。同步后的 report-agent 原验收脚本也已独立复跑通过：Run `f1805b7b-b06b-47b9-87bc-07aa5dca85de` completed，`hr-structure-report-202609.html` 可读取，业务查询 1 次，重开校验通过。
- 内核首轮受限运行的 runtime-history 触发 Node 26 原生断言；允许本机测试资源后重跑整个定向组 56/56 通过。

验证脚本、完整日志及机器可读真实交付摘要保存在 `/tmp/agentloop-consumer-update-20261204/`。

## 验证边界

未重启现有业务服务进程，未远程部署；生产 Redis/TiDB 迁移、真实业务数据全流程、全部 HR 场景、完整界面交互及最终用户验收未验证。Report 的两个跳过项为 Redis/TiDB 和离线 TiDB 迁移。本次只运行相关内核定向回归，未宣称全量内核套件通过。Desktop、Local Runtime 和 Multi Runtime 未在本次安装或重新验收。
