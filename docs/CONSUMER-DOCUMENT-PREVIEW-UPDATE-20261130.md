# 三应用内核及预览更新（2026-11-30）

已先提交，再从提交快照重新构建：

- `2dee51d`：统一广义 document 匹配、真实五文件绑定及交付回归。
- `6003d4a`：DOCX 表格元数据、共享预览渲染器、CSS 与回归。

内核与共享预览组件构建通过。为了保留三个应用不同的既有内核修复，安装包以各应用当前固定包为基础，只替换本次已提交源码构建出的 `dist/runtime/tool-progress-policy.js`、`dist/runtime/process-artifacts.js` 及对应声明。逐文件比较确认其他包条目均未改变。hr-agent 已有相同 DOCX 元数据，因此其新包实际只改变匹配模块。

| 应用 | 新 vendor 包 SHA256 前缀 | 类型检查 | 应用回归 |
| --- | --- | --- | --- |
| hr-agent | `1312a219557f` | 通过 | 全套 22 通过 |
| report-agent | `1312a219557f` | 通过 | 全套 79 通过、2 跳过 |
| data-agent | `8161c8ca4df6` | 通过 | 相关 33 通过 |

包名为 `zhujun-agentloop-0.1.0-document-preview-<上述前缀>.tgz`。每个应用已更新 vendor 包、package.json、package-lock.json、node_modules、web/artifact-preview.js 与 web/artifact-preview.css；来源、完整哈希与差异条目在各应用 `vendor/kernel-document-preview-20261130-provenance.json`。只改变 kernel 依赖项，其他 package.json 内容保持。

共享组件浏览器 JS 使用 esbuild 从 `6003d4a` 的 `packages/agentloop-artifact-preview/src/index.ts` 构建（bundle、esm、browser、es2022、minify），CSS 来自同一提交的 markdown.css。安装时已保留原文件备份，未修改 Skill、业务源码和运行数据。

## 实际消费验证

- 三个应用均从自身 node_modules 加载匹配函数、WorkProductContext、绑定工具和交付候选构造器，重放原 Run `e21a8445-781c-474d-9301-530c2c0852f6` 的生产回执、首次五文件选择与验收回执；原版本 ID 一致，带 workspaceRoot 实时 bytes/sha256 检查通过，候选完整保留 3 DOCX + PDF + XLSX。
- 三个应用安装的 DOCX 解析器与各自 web/artifact-preview.js 联合执行，合成 DOCX 的合并单元格、列宽和 colgroup 正常保留。
- 安装后每个包的所有文件均与 vendor tgz 逐字节一致，锁文件与实际依赖一致，浏览器资源哈希与构建产物一致。
- hr-agent 与 report-agent 全套 Node 测试通过（report-agent 两项按配置跳过）；data-agent 执行 artifact-handoff、artifact-bundle、server、run-stream、skill-action-integration、result-reuse、pie-result-reuse 共 33 项通过。没有将这些受控测试称为真实业务模型验收。

## 尚未验证

本轮未重启三个本地服务，已运行进程可能仍保留旧模块；新进程将加载更新后的依赖。未重跑 HR 原始真实模型请求，未执行此次新资源的浏览器视觉验收，未更新生产环境或 Desktop 安装。不能据此宣称应用全链路已修复。

内核两项源码提交已完成，未推送。应用更新未提交；report-agent 原有大量未提交修改、data-agent 无关未跟踪文件、hr-agent 非 Git 目录均保持原状。
