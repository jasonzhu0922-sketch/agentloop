# Plan / Skill / Repair 贯穿修复实施记录

2026-12-07。对应 [统一设计](plan-execution-convergence-unified-design-20261207.md) 及 c5249921、13e99c1e、ae3077ff 的正式事件。本文区分已实现、隔离验证和未验收范围。没有提交、安装新 vendor、重启服务或发布；原 Run 与其工作区没有被修改。

## 修复的实际契约

执行模型必须能在“做一个有用动作”与“提交当前候选”之间直接选择；局部错误不能抹掉已确认的方法、业务条件、输入或当前成果版本。旧失败不能成为新版本已失败或已污染的证据。

- **PlanDraft v2**：每叶显式选择 `execution.kind=skills|capabilities|conversation`。Skill 路径由 bindings 编译为已有 skillIds 和执行权限；遗漏是可定位的未完成决策，不再默认无 Skill。conversation 不能冒充文件生产。v1 草案、旧 outcomePlan、确定性宿主编译入口仍可读。`ModelPlannerOptions.draftProtocol` / `RunService.planningDraftProtocol` 可选，嵌入默认 v1；Multi Runtime Host 显式启用 v2。格式匹配候选不再声称“用户明确选择”。普通来源型文件请求不再默认拆事实叶；data-agent 的领域拓扑继续成立。
- **局部纠正连续性**：非法父集合编辑原子拒绝后，原候选、允许成员和下一 revision 仍在；不再因纠错本身失败丢失诊断、提前 no_strategy。revision 独立评审拒绝后，增加可选策略字段纠正，完整决策入口继续存在；合法 criteria、Result 输入及来源字段精确保留，再经准入和独立评审。
- **完成候选**：`submit_step_candidate` 是内核控制入口，映射既有文本候选评估链，不赋予完成权。`stepCandidateControl` 默认关闭，Multi Runtime 显式启用。仅在当前依据可送评估时暴露；该阶段完整响应通过控制/效果互斥检查后才派发，混合批次无效果。纯澄清不增加工具；旧嵌入和普通动作流式派发行为保留。
- **协议固定**：新 Run 在 canonical 与规划恢复上下文保存 executionProtocol。重开和技术恢复遵守原协议，canonical 仓储拒绝运行中替换协议；旧 Run 缺省保持旧行为。未改变 Prompt 布局或评估方式默认值。
- **Skill 生命周期**：新成功回执标记 ensure；同作用域、相同安装、相同 retain 组合且精确正文一致时保留 activationId。真正切换、缺正文、更新、过期、新叶仍重新激活；历史事件保持旧 switch 语义。旧回执不再指示重载，当前 reloadRequired 才说明需要重载。精确正文已驻留且 provider 允许时，可整组释放已配对重复 load 交换；保留 reasoning continuation。load 不再声明产生 explicit_caveats，setup 也不能重置探索计数；候选阶段不优先推荐 load。
- **repair 触发**：正式 `not_started` 回执不启动成果缺陷 episode。达到已有检查点时，若刚提交了当前成果版本，给该 episode 一次执行/验证机会，保留失败与累计计数，不把写入认证为修复；反复改名/写入不能续期。一般停滞仍使用既有预算和 canonical 恢复，未放宽验收。
- **恢复能力**：按准入替换责任和目标交集继承该制作步骤中尚未交付的物理变更及同路径历史，保留来源与顺序，排除无关 sibling。不扫描工作区猜成果，不复制所有 Result。独立 revision assessor 同样收到当前版本投影。结构化失败的 sourceRefs 与已观察版本匹配后，旧诊断随输入变化标为 historical；当前新版本继续保持未验证。
- **取证与中断**：失败 recovery evidence read 增加有界 code、selector、offset/limit 诊断，不记录正文。替换计划 continuation 的模型流异常复用普通执行的安全暂停入口；已提交工具效果不重放。HTML `</h1>` 不再被命令预检误识别为绝对路径，源码中的真实绝对路径仍校验。
- **评估阶段容量连续性**：原稿后期复跑暴露两份各 228,110 字符的命令输出在评估阶段重新展开，导致输入估算 192,795 / usable 115,712，保存候选后暂停。评估提供 `read_result` 时，现在复用执行已有的 `contextCommandResult/v1` 有界视图；保留完整效果状态、文件变更、Result 身份、流长度与不完整标记及精确读取路径。完整证据与校验权威不变，没有 reader 或有效 Result 身份的旧调用方保持完整旧输入。独立评估重试只新增一次请求（供应商实报 input 100,148），没有重放业务工具或重生成文件，终态 completed。没有扩大窗口、压缩原始事实或切换布局。
- **指导作用域**：practice 可带可选 executionScope，旧配置语义保留。演示制作配置升级到 1.1.0，仅投影到制作/交付/修复演示叶，去除隐式强制选 Skill 指令。领域规则和 PPTX 制作语义仍归包所有。
- **PPTX 包责任**：移除不成立的“安全字体/零 QA 风险”断言，说明字符覆盖和字体替换风险；Office 包装器增加可选、可重复的 `--font-dir`，通过临时进程 Fontconfig 目录提供授权字体，不扫描别包、不全局安装字体。已有调用保持原环境。内容指导要求对照数量/人物关系/否定范围/引用，禁止以“推断”标签虚构具体数字；没有图片观测工具时必须标明未做视觉验收，转换/列目录不能冒充查看。

## 验证与证据

可复验材料在 [verification/convergence-20261207](verification/convergence-20261207)。测试导入钩子将下游公共和内部内核导入都映射到同一候选 dist，没有改下游 node_modules 或 vendor。

| 验证边界 | 实际结果 |
|---|---|
| 本轮重点内核/跨边界回归 | 188 项通过；新增案例包括错误字段纠正、ensure 生命周期、候选与效果互斥、当前版本待验证、两次恢复来源、语义策略编辑、协议固定及恢复 continuation 断流 |
| Chat Completions / Responses SDK 最终发送体 | prefix/history 合同 36 项通过；与重点集重叠，不累加。另 Local 配置重开 / Host 代理 25 项通过 |
| 完整内核检查 | 2212 项：2090 通过、116 失败、6 跳过。修改前快照 2193 项：2048 通过、139 失败、6 跳过；规范化用例名对照未发现新增失败。快照使用当前共享测试/包资产，受同工作区并行改动影响，不能把差额全归本修复。research 包已由其他工作删除，相关失败保留，没有恢复它 |
| data-agent 应用消费链 | 47 项通过：固定/可选规划、领域约束、两次技术替换、Result 身份、Python SQL producer、JSON 续读、计算、复用、空结果、流中断、HTTP 设置/鉴权 |
| data-agent Python | 497 项运行，16 跳过，其余通过；包含 LIMIT/API 分页、字段/关系/时间绑定、query preparation、增量 working set、source error 和 Result 运算。临时目录显式使用真实 `/private/tmp`，避免 macOS `/var` 别名触发缓存真实目录限制 |
| 构建/类型 | Kernel、Local Runtime、Desktop、Multi Runtime 通过；Data、Report、HR 对候选声明文件 typecheck 通过 |
| Report / HR 消费回归 | Report 19 项，HR 6 项通过。HR 包括真实本地 HTTP 上传和 owner 边界；不等于业务报表/HR 生产全流程验收 |
| 原 ae3077ff 只读事件回放 | seq1216 后 16 个相关回执保留，4 条中间路径恢复；part 与 generator SHA 精确匹配。旧 geometry 失败标 historical，未将新文件当已验证。见 current-products-replay.json |
| 末轮修正回归 | 内核 112 项、PPTX/包边界 23 项通过（有重叠，不与前文相加）；另评估投影 14 项通过。Data Agent 两次技术替换、Python producer、断流、评估容量、类型计算等 12 项从实际项目根目录重验通过；候选内核构建通过 |
| 字体隔离实验 | 复制的同一封面显式选择 Noto Sans SC，并通过新 Office 包装器提供现有授权字体目录：PDF 实际嵌入 NotoSansSC，中文抽取恢复，独立查看栅格后方框/缺字消失。仅该页字体反证，不是整稿视觉验收 |

全量失败仍需按所属任务处理；本轮不声明全套绿色。工作区另有容量 admission/JSON 读取治理并行修改，最终构建包含这些当前源码。其新增 contextPolicy 默认保持 legacy，本轮没有启用该试验或将其收益归入本修复。曾出现并行 build 清 dist 的 ENOTEMPTY，随后顺序重建成功；一次并行变化带来的 navigation 类型错误作了等价类型修正，未更改读取语义。

## 真实模型样本

全部使用项目既有供应商，实际模型 deepseek-v4.1-flash、history-prefix-v1。后两项使用完全合成数据；未查询生产语义库或业务数据库。原设计稿的新外发最初被自动审批拒绝；随后用户明确回答“允许原稿隔离复跑”，据此启动原稿独立验证。原稿结果另列，不冒充受控 A/B。

| 样本 | 结果 | 耗时/请求 | Skill / repair |
|---|---|---|---|
| 合成观测与自然月解释 | completed，value=42、2026-11 区间 | 7.9 秒 / 3 | 0 / 0；走会话路径，没有验证模型规划 |
| 合成 4 页 PPT，第一次 | completed；首轮草案拒绝后改为单生产叶 | 104.2 秒 / 24，input 1,449,890 | load=1，repair=0，candidate control=1 |
| 同一合成 PPT，后期候选 | completed；单生产叶绑定 pptx，无规划/工具拒绝 | 88.3 秒 / 15，input 774,682 | load=1，repair=0，candidate control=1 |
| 真实 DataAgent 宿主＋合成 Python 查询 | completed，回答 42；首次 output 路径被策略拒绝（not_started），只修参数后成功，物理 acquisition=1 | 12.5 秒 / 5，input 115,055 | load=1，repair=0 |
| 授权原稿，第一轮 | completed，但独立验收失败：中文方框/缺字、加入无依据的“3小时以内”，且没有图像观测却声称逐页看图 | 164.2 秒 / 21，input 1,198,819 | load=1，repair=0，candidate=1；11 页 |
| 授权原稿，更新包后 | 12 页；候选诚实披露视觉检查未完成。首次评估容量暂停，保留同一候选；容量修正后仅重试评估并 completed | 制作至暂停 312.5 秒 / 21，input 1,182,916；评估重试 11.7 秒 / 1，input 100,148 | load=1，repair=0，candidate=1；重试无业务工具调用 |
| 最新 DataAgent 宿主＋同合成查询 | completed，回答42；仍仅修 output 参数，acquisition=1 | 14.4 秒 / 5，input 115,399 | load=1，repair=0 |

两次 PPT cache usage 都有供应商逐请求报告，详见各 summary 的 coverage；不把前缀哈希当命中。两次输出不同、过程不同，而且期间有修订，不能作为受控性能 A/B。data-agent 样本沿应用 auto_approve，不能当独立语义评估；真实业务 SQL 的反复语义 repair 仍需固定目录/数据/模型的业务验收。

合成 PPT 仅确认原生可编辑结构、页数、抽取文字与已声明检查，未完成逐页渲染目视。第一份合成最后使用 register_artifacts；第二份终态文字只有路径，交付呈现仍需单独复核。原稿第一轮的 completed 被独立检查证明不代表质量通过；更新包后的第二轮只证明候选/评估连续性和如实披露，没有完成独立逐项内容或整稿视觉验收。用户随后明确“允许视觉校验缺口”，本轮接受该缺口，不将其写成通过，也不为此扩展多模态内核。所有 PPT 都是诊断产物，不作为用户正式 PPT 交付。

## 兼容迁移与剩余工作

1. Multi Runtime 显式采用 v2 和 candidate control；重启后只影响新 Run，旧 canonical 仍沿原协议。可将 Host 配置改回 v1/关闭 control，不改历史记录。Local/Desktop 和第三方 RunService 默认保持原协议；确定性 data-agent 不新增模型 Plan 调用。
2. 新字段皆可选，旧事件可重建；Result 授权、当前 Skill 撤权与包摘要复核、源范围、工具结果配对、Terminal Committer 以及评估默认均保留。
3. 核心故障链已修，但统一设计并非全部完成：检查点通常仍经既有 replacement Plan 恢复，尚未实现统一同叶诊断续程；旧多计数器没有完全合并；未实现格式包对象编辑；证据读取全失败后的推理证据约束仍主要依赖明确当前视图与评审，没有可证明的因果断言校验。
4. 原两任务的受控同题对照未完成；未测批量 repair 触发率、进入 repair 后恢复率或完整业务正确率。需要独立固定样本与配置的验收，不能从成功两个样本推算收益。
5. 原文、原 Run、vendor 安装、运行进程均未变更。本轮没有提交、推送、发布或重启。本次原稿发送已取得明确授权；该授权不代替生产发布或重启。

## 2026-12-11 普通交付的首轮草案

2026-12-13 对领域 Skill 的首轮方法选择补充了范围修正：取数候选不能因为 Resolver 的 source=none 自动走直接文件交付；普通交付的省略继续保留。混合产物模式、真实模型和消费方验证见 [首轮 Skill 与方法选择结果](planner-first-choice-skill-method-results-20261213.md)。

带 TaskSpec 的 v2 编译器可以为普通交付叶从正式目标和当前可用能力绑定交付方法。规划视图只列出符合条件的目标 ID。当前轮必须已明确输入模式、证据策略和指定能力要求；创建新文件还需要可从给定内容创建文件的通用操作。复用 Result、编辑既有产物、采集来源、执行指定 Skill 和修复步骤继续走显式路径。相关输入仍须通过正式授权和准入，文件仍须具备可验收的当前版本。会话明确无来源需求时，可见附件继续出现在目录中，选定的输入才参与相应证据策略。

对 efb9f7e6 的只读回放保留原始任务理解、会话解析、目标和首次草案中的步骤，测试端仅省略执行方法。在隔离目录下，Chat Completions 和 Responses 两种适配器均接受首轮草案并编译出工作区写入能力。该回放使用受控模型响应。Desktop 隔离 API 测试覆盖带附件的新任务、实际写入、正式交付和下载比对。Data Agent 以候选内核运行固定及可选 Planner、恢复和来源复用测试。真实供应商的首轮成功率、已安装应用的线上表现尚未测量。
