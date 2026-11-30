# 宿主工具精确名称排除策略（2026-11-29）

## 生效规则

宿主只维护 excludedTools。每次执行时仅检查实际 Tool 的准确名称是否在排除名单中，其余交由内核注册目录、作用域、Run Grant 和原有执行保护决定。不按旧启用名单、启动时目录快照、前缀、相似名称、别名或委托操作名推导排除。新增和改名后的工具默认跟随内核；工具被移除时，旧排除项保留但不阻断启动。重新提供完全同名工具时，明确排除仍生效。

Skill 可见性、用户授权和命令/文件保护继续独立生效。宿主放行不创建工具，也不扩大内核 Grant。放弃并移除了本次临时增加的工具稳定 ID、权限继承和旧名转发方案。

## 配置和管理页

两端 schema 均为各自的 capabilities/v3，使用 disabledSkills 与 excludedTools。旧启用名单中的缺席无法证明用户明确排除，因此不转换为排除；旧文件先备份，再原子写入。data-agent 原有 9 项 Skill 禁用选择完整保留。当前两端工具排除名单均为空。

管理页勾选含义是排除；缺席工具的排除项保留且可取消。保存接口使用 excludedTools，旧 enabledTools 请求明确报错，避免旧页面静默覆盖。损坏格式、重复名称、陈旧 revision 和外部文件变更仍明确拒绝。

## report-agent 验证

已锁定、安装与 data-agent 相同的历史产物修复包：vendor/zhujun-agentloop-0.1.0-history-artifacts-428c2b65b2d5.tgz。
包 SHA-256：428c2b65b2d52828fb761a29ebdf5b1675b8aba3440b8c986f036560e5deb20f。
锁定依赖、安装包 integrity 和四个历史模块哈希一致。73 项完整 Node 回归及类型检查通过；真实应用旧名称配置启动、完成 Run 和重开测试通过。

最初重启因旧 computer_read_json 配置与目录强绑定失败；最终使用通用排除规则恢复，无单工具特例。无活动 Run 时优雅重启，验收 PID 8562、端口 8820，原有 138 个 Run 不变。SQLite 存储配置不变，没有改接 SQL 历史视图。

本地未认证接口返回 401。现存初始密码登录返回 401，没有重置账号或绕过鉴权；不声称实际 report-agent 登录会话页面已验收。身份和 HTTP 交付由隔离真实应用回归覆盖。

## data-agent 验证

117 项完整应用回归、6 项 Redis/存储回归及类型检查通过。覆盖新增、移除、改名、同名恢复、大小写/前缀不匹配、运行时注入、未知历史名称迁移、真实 ToolRegistry Grant、排除前无副作用及 Skill 独立控制。

真实 Redis 应用在仅包含已移除或改名旧工具的配置下启动，完成 HIL、文件证据、Run 重开、Redis 重启以及写工具排除持久化测试。

无活动 Run 时重启，PID 727 到 10979、端口 8810，190 个 Run 保持不变，前后活动 Run 均为 0。启动时间为 2026-11-29 00:00:49 Asia/Shanghai，UTC 2026-11-28T16:00:49.883Z。实际已登录管理页及刷新后显示 15 个工具，排除复选框全部未勾选；未改变实际权限做 UI 测试。

此次只调整宿主配置策略与管理页，继续使用已验收历史修复包。

## 文件与证据

data-agent 修改：src/runtime-capabilities.ts、web/capability-settings.js、设置/策略测试和相关验收脚本。
report-agent 修改：src/runtime-capabilities.ts、web/settings.js、设置/策略测试。
data-agent 证据：outputs/tool-exclusions-20261128/ 内 tests.txt、redis-tests.txt、typecheck.txt、restart.json、browser.json。
report-agent 证据：outputs/history-artifact-refresh-20261128/ 与 vendor/history-artifacts-20261128-provenance.json。

PID、数量均为验收时快照。无关未提交修改保留。未提交、推送或生产发布。
