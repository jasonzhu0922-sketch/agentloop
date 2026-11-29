# Desktop 内核升级与 Skill manifest v2 验收

日期：2026-11-27。源基线：5770619fb4d688e5a6ed1c2ca37d4e5399ed3cde；本次修复为当前工作区未提交变更。

## 结论与范围

源码 Desktop 开发实例和隔离 Desktop 账户已验证真实模型、Skill 上传、Runtime 选择、加载、原生动作、正式 Assessment 与最终对话交付。两个已配置模型均完成 v2 JSON 类型参数动作，实际脚本结果为 rows=3、total=2794、request.multiplier=2；修复后动作均仅执行一次。无 manifest 的知识类及脚本类 Skill 仍可用。

没有发布、推送或更新 `/Applications` 下的正式安装。设备上已有 v1 包仍需 Skill 作者迁移、重新打包及安装。不能将本记录当作正式安装包升级完成、所有业务 Skill 已迁移或业务连接验收。

## 实际复现与修复

1. **成功操作过早退出原生对话尾部。** v2 动作的成功 Result 已完整进入 currentEvidence，但下一请求的原生 call/result 被立即释放，原生对话尾部保留旧 load_skill；模型重复提出相同动作。每次都有独立模型请求、toolCallId 和真实进程执行，不是 Runtime 恢复或自动重放。修复在 ContextAssembler / DecisionWorkingSet / CurrentEvidence 的传输边界：当前作用域最新已提交 write 操作先保留原生 call/result，后继已提交决策出现后才沿原规则释放。证据 inventory 与语义身份保持不变，同一回执不会在结构化区重复放置。此规则依据工具 effect，与 Skill 名、动作名、参数和业务内容无关；不禁止合法重复操作。
2. **没有生产者的语义要求被当成收据前置条件。** Plan 可能要求 source_summary，但准入 binding 没有能发布这一收据的生产者，Runtime 仍提示 acquire_source_evidence。现在仅将可由已准入生产者产生的非文件收据纳入 Runtime 收据策略；原 Plan、requiredFacts 与 Assessment 要求保持完整。未把 stdout 伪造为已满足收据；有明确生产者的收据及文件验收边界继续保留。单独修此处时仍重复 27 次，证明它不是重复执行的完整修复。
3. **Desktop 丢失 v1 迁移原因。** manifest parser 保留 SKILL_PACKAGE_INVALID 与结构化版本诊断，package inspection 原样传递，本地导入映射成 skill_manifest_v2_required；UI 显示 schema、serialization、effect、replayPolicy 的迁移要求。v1 上传返回 HTTP 400，Runtime 选择不变，失败 staging 清理，不执行旧包。

## 真实模型对照

每个样本使用隔离数据目录、测试身份和同一统计脚本；现有模型配置及凭据只读加载，配置协议与驱动保持不变。身份服务使用显式测试注入，非真实云登录验收。输入数据为验收自造数据，不是业务数据库。

| 样本 | 成功动作数 | 执行阶段模型调用数 | Run 状态 | Run ID |
| --- | ---: | ---: | --- | --- |
| DashScope 修复前 | 5 | 7 | completed | 27fb5ef7-b4ca-4499-80e4-c31493c67a59 |
| 宝云模型修复前 | 30 | 32 | completed | 3a4b4efb-8129-404f-a967-ca1b2c9c8491 |
| 宝云仅收据修复 | 27 | 31 | completed | ca50a659-8591-4b6c-8220-5910246a6027 |
| 宝云完整修复 | 1 | 3 | completed | 3369b78b-bb8e-4050-aec2-0dc80e2ca040 |
| DashScope 完整修复 | 1 | 5 | completed | 1dbcd024-0350-4d6f-a2d0-71bdb04d48bc |

这是有限真实样本，模型/网络存在变化，不据此承诺固定延迟或所有 Provider 表现。DashScope 最终样本仍有额外读取调用；没有将其称作最短调用链。

## 升级影响

- v1 manifest 明确拒绝，不存在兼容执行或任意命令降级。仅替换 schema 字符串不够：须补 inputs.schema/serialization 与 actions.effect/replayPolicy，并满足占位、可选位置参数后缀等校验。
- v2 以包 hash、Skill/executor/action 绑定原生工具。load_skill 成功提交前不暴露，切换默认卸载旧 Skill 工具，retainSkills 显式组合；恢复沿正式加载事实，不从正文猜测授权。
- effect/replayPolicy 不能放宽底层命令的保守 write/exclusive/unsafe-replay 边界。类型错误在启动前拒绝；一参数一 argv，不做 shell 拼接。
- 无 manifest Skill 不受 v1 拒绝影响。
- 仓库应用 data-analysis 及本机历史/用户上传包仍存在 v1。它们是迁移阻塞；本次未修改这些业务包或用户安装。bundled PPTX 源码为 v2，但已安装旧发行物中仍有 v1，需随 Desktop 新发行交付。

## 回归与证据

- kernel、Local Runtime、Desktop 构建及 Desktop 类型检查通过；git diff --check 通过。
- 内核相关 13 个测试文件：259 通过、0 失败，含真实 macOS sandbox、类型参数、取消/超时、作用域、Skill 目录切换/恢复、文件交付与 PPTX。
- Desktop：222 通过、0 失败。
- Local Runtime：126 通过、0 失败，含新增 v1 导入迁移与无半安装回归。
- 新增首次消费测试覆盖原生回执、无结构化重复、重启一致与后继决策释放；原有读证据压缩、HIL、未知效果和合法重复写入测试保留。
- 没有宣称整个仓库全套全绿：非本次范围的旧 catalog 测试仍引用已不存在的 apps/agentloop-app/custom-skills，并且部分应用 fixture 仍引用 v1 data-analysis。初次未构建/受沙箱限制的测试输出不作为最终结果。

证据目录：`outputs/desktop-manifest-v2-20261127/`。`summary.json` 提供样本 ID、真实调用数与结果；各样本 `events.json` 保留完整因果链。`final-dashscope/report.json` 包含知识类、脚本类、v2 动作与 v1 上传拒绝；`native-fix-bao/report.json` 是同模型复核。最终日志为 `final-kernel-regressions.log`、`desktop-tests-final.log`、`local-runtime-tests-final.log`、`build-final.log`。可选 request 文件仅记录模型请求和自造验收内容，不含模型 API Key。

## 后续授权：来源包迁移与本机安装

用户随后要求继续迁移已有 Skill，并同步升级本机 Desktop。以下状态覆盖前文“未安装/未迁移”的初始验证范围；没有发布远端更新 feed。

- 仓库 `apps/agentloop-data-agent/skills/data-analysis` 和 multi-runtime 的 9 个本机 custom-skills 来源包已迁移为 v2。custom-skills 本来就在 Git 忽略目录中，原始 manifest 已保存在证据目录，不声称这些本机资产已经随 Git 提交交付。
- 7 种 Desktop 用户包已生成 v2 安装包：data-platform-query、hr-report-data、oa-doc-data、hr-report-analysis、data-analysis、travel-vehicles-nl2sql、travel-vehicles-query。出行两个包没有 sidecar 时，沿用其账号库中当前 active 声明，未让模型重新解释。
- 保留 v1 输入的 string/单 argv 语义，补显式 schema/serialization 与保守 write/never。两个可选 flag 使用独立动作：probe-values 默认脚本 limit，probe-values-limit 明确传 limit；preflight-catalog 默认 query，preflight-catalog-query 明确传 query。脚本不变，没有把可选 flag 留作悬空参数。
- 17 个包版本、69 条原动作映射通过相同 opaque 字符串的 argv 等价核对；142 个原用户包文件逐字节一致（manifest 的协议修改和两个保存的声明文件除外）。7 个用户包经隔离真实 Desktop 导入、Runtime 选择、启动均 ready，未进行业务查询。
- 开发版当前账号 data-platform-query 已经正常导入替换；原 packageId、Runtime Skill 选择及 MCP 选择保持一致，v1 包诊断消失。
- 本机 `/Applications/玄武.app` 已由用户通过 macOS Installer 安装为 0.1.9、序号 24。安装后核对实际 backend/supervisor 路径、源码 HEAD、dirty 标识、内核文件 hash 和 updater active baseline=24；实际运行没有继续指向旧下载 payload。
- 正式账号 7 个用户包已使用**安装包本身导出的** DesktopAccountManagers、设备锁、正常 import/lifecycle API 完成替换。原“本机 Runtime”“纪检审计”的 Skill/MCP 选择和启动状态保留；迁移后无这些 v1 Skill 包诊断。原历史内容寻址缓存不改写。Local 渠道当前没有安装应用，仅保留已准备好的 v2 包，不把历史目录当成运行实例。

新 PKG：`apps/agentloop-desktop/release/production-0.1.9-seq24-manifest-v2-20261127-ready/AgentLoop-Desktop-0.1.9-production-mac-arm64.pkg`。PKG 构建、codesign deep/strict 与完整可重定位烟测通过，覆盖真实 python/python3/node、模块导入、Office/PDF 生成转换、静态界面、账号服务对无效凭据的拒绝、后端正常关闭与重启。第一次构建因旧 Python 构建源缺 sqlglot30 且在线源不可用失败；最终复用上一发行物已验证的 Python 基线，在独立副本补构建用 pip，离线完成依赖校验并裁掉 pip，没有降低 requirements。

旧应用和三个账号的 SQLite 一致性快照、Skill/凭据库备份在证据目录 `pre-install-backup/`，该目录仅本机使用。用户最终完成 PKG 安装；无密码 CLI 安装和手工 bundle 替换都未成功，不将那些尝试称为安装。手工尝试产生的未使用 stage 与空备份目录已清理。

后续全 kernel 套件：877 总计，874 通过、1 个既有 `failure-report` 错误码断言失败、2 跳过。原先依赖 v1 业务包的失败已消除。data-agent 常规 21 项通过；未运行需显式连接的 TiDB live 测试。全部包与迁移记录在 `migration-contract-verification.json`、`migrated-skills-desktop-acceptance.json`、`user-skill-install-development.json`、`user-skill-install-production.json` 中。

## 实际安装版最终验收

使用 `/Applications/玄武.app` 的真实 DesktopAccountManagers、当前账号模型配置、包内 Python 和正常命令授权，建立独立“内核 v2 升级验证”Runtime，仅执行自造 CSV，不执行业务查询。最终 Run `ae6c4694-6669-49f5-a730-8a104260f19b` 使用已保存百炼 `ds-model-flash`：completed，原生动作 1 次，参数 request.multiplier=2，exitCode=0，rows=3，total=2794。事件和结果为 `installed-v2-verification-events.json` / `installed-v2-verification.json`。这是安装版宿主管理 API 发起的真实 Run，不冒充浏览器发送验收；此前用户已确认安装并登录。运行后管理器关闭并重新打开安装版，登录会话可能需要重新建立。

保留两轮不计通过的记录：首轮维护 harness 漏传 Desktop API 正常设置的 allowDangerousTools=true，虽 completed 但动作 0 次，验收断言明确失败；修正授权后宝云 `bao-ds-flash` 真动作成功 1 次，但其 Assessment 判断不自洽而终态 ASSESSMENT_ERROR。没有改写失败终态或放宽评估来取得通过；换用账号已配置百炼模型后正式通过。对应文件 `installed-v2-ungranted*` 与 `installed-v2-assessment-failed*` 可追溯。

本机序号 24 未发布到远端 feed；后续向这台设备发布更新应使用大于 24 的序号。没有提交或推送代码。产品修复、来源包迁移和实际安装结果分别记录，不能由一次样本推定所有业务连接与全部模型均已验收。

最终重开验证：安装版实例锁与 `/__desktop/instance` 一致、ready=true，且日志出现新的 POST /api/auth 200。现远端 feed 仍是序号23，本机24对旧 feed 报 desktop_module_replay 是现有回放保护的预期结果；本次未为消除此提示而降低本机序号或修改远端发布。后续正式 feed 必须高于24。
