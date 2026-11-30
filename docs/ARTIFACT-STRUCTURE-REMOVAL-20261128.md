# 删除内核的产物结构与交互校验

日期：2026-11-28，Asia/Shanghai。状态：源码与受控链路验证完成；未提交、推送、发布、重启服务或进行真实模型验收。

## 授权范围与职责

用户确认第四项直接从内核删除，不新增 Skill 接管机制。第二项的统一证据入口、精确文件身份、版本、回执引用和交付状态链路保留；第三项已完成的最小文件证据准入原则继续生效。

产物结构、应用可打开性、格式质量、排版、渲染和交互检查由实际执行任务的 Skill 决定并执行。本轮未修改 Skill 包，未新增 Skill manifest、注册协议或另一个证据入口。保留既有外部 Provider 接口，仅作为原有证据接入机制，不内置具体实现。

## 变更

- 删除 ArtifactAcceptanceService 中 HTML/HTML-PPT、Word/OpenXML、PDF、CSV/JSON/Markdown、图片和音频等结构检查实现。包括 DOM 幻灯片约定、导航信号、脚本语法、包条目、PDF 文本层、图片尺寸和 WAV 头等。
- 删除 Playwright 产物验收 Provider 及公开导出，取消 LocalFactory 与云 Runtime Host 的自动注册。通用浏览器及文件工具保留。删除独立 CSV verifier 和内核对 htmlparser2 的直接依赖；其他组件的传递依赖不清理。
- 统一入口 verify_artifact_acceptance 和 agentloop.artifactAcceptance/v1 保留，内置能力收敛为 kernel.file：路径、非空、字节可读、SHA-256/完整性。
- kind/profileId 继续作为兼容和路由标签，不作为格式证明。accepted 仅表示所记录的文件检查成立，不代表内容、结构或用户任务已验收。工具描述和源码注释明确限定证明范围。
- 写入及转换回执不再因为 acceptanceProfile 元数据存在，就宣称 format_matches_request。
- Planner 能力目录从实际声明的就绪检查推导可生产证据，不再默认宣称内核能证明格式、可打开性或导航。通用文件能力在冻结契约评估时只覆盖中立文件事实，不能覆盖专业检查。
- 请求或契约明确列出但没有实现的检查保留 skipped_unavailable；新契约下阻塞检查缺少能力会拒绝准入，不删除原要求，也不制造通过。

文件存在性、非空、检查期间改写/删除导致证据失效、目标及版本绑定、多文件原子集合、候选与 Assessment 发布和最终实际字节核对继续保留。原始目标的格式/内容仍属于任务要求，但内核不再解释文件内部是否符合该格式。

## 历史与兼容

Git follow 历史表明结构检查和 Playwright Provider 在 2026-08-26 的 b7fb0f8 中已存在；同日 0ccda2f 增加 PPTX 导航证据；2026-08-31 的 74aabd3 将它们搬入 monorepo packages。

公开函数 createPlaywrightArtifactAcceptanceProvider、createProbedPlaywrightArtifactAcceptanceProvider 及对应 Options 类型已删除，两个仓库内宿主调用已清理。外部消费者若显式导入这些函数，需要随发布调整；本轮没有兼容空实现。

持久化历史回执不重写。旧冻结契约若要求已删除的 kernel.static 或浏览器能力，不得由 kernel.file 冒充；必须沿现有能力缺失/恢复路径处理。新评估契约默认开关未改变。旧式可选格式条件可能形成 completed_with_unverified_quality，保留真实未验证状态。

## 验证

日志：.workspace/artifact-skill-boundary-20261128/。工作区含大量既有及同期未提交变更，本轮保留这些变更；结果只证明所运行快照，不代表干净 HEAD 或已安装应用行为。

| 验证 | 结果 |
| --- | --- |
| Kernel 最终构建 | 通过，build-final.log |
| Local Runtime 最终构建 | 通过，local-build-final.log |
| 22 个相关测试文件 | 320/320，focused-final.log |
| 转换与统一回执专项 | 8/8，conversion-receipts-final.log |
| LocalFactory 契约与重开持久化 | 1/1，local-contract.log |
| unit 全量 | 491：490 通过、1 TiDB migration 既有断言失败，unit.log |
| kernel 第二次全量 | 895：889 通过、6 失败，kernel-final.log；端口/系统 sandbox 限制、no_progress 旧断言及同期读取接口的 NUL 窗口差异 |
| Local Runtime 全量 | 127：122 通过、5 失败，local-runtime.log；端口监听和 sandbox-exec 受限 |

新增 19 项 file-evidence 测试证明：各格式仅记录字节，不因损坏或自定义结构虚构格式/交互结论；请求的无实现检查未验证；空文件即使 requiredChecks 为空也拒绝；能力目录只含通用文件事实；写入/转换不再制造格式证据；专用浏览器 Provider 与宿主注册已删除。

原协议与契约测试的专业检查改为明确的受控外部 Provider 观察，继续验证同格式目标隔离、能力来源、矛盾/失效证据、明确强检、语义拒绝和恢复；这些 fixture 不实现新的专业校验器。HIL 测试同步断言可选格式检查为 unverified，回执与 canonical 交付仍成立。

另行运行 computer-tools（排除先前已知的 append/visible-directory 断言）得到 75/78；三个失败来自同期读取 schema 变更。首次全部 computer-tools 在该接口变更前为 116/118（连同其他三个文件），仅剩 append/visible-directory 两个既有失败。本轮未修改这些读取行为或放宽断言来获得全绿。

未完成的验证：真实模型与真实 Skill 产物质量流程、安装包、外部 API 消费者升级及生产环境。没有用受控回执或文件哈希证明专业质量。
