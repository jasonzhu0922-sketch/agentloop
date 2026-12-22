# 目标产物登记契约（2026-12-20）

## 问题与目标结构

Run `0a473846` 的上一轮明确提出 SVG 路线图，用户确认后，Resolver 把路线图保留在有效目标文字中，却只形成 conversation 交付目标。Planner、登记和终态检查随后只承接这份不完整清单。

任务操作类别与交付文件清单独立。Resolver 必须明确给出全部用户要求或已确认的终端文件，无文件时给出空清单；不得省略后静默生成无文件解释。已有 canonical deliverables、目标、Action/Result 和登记快照继续作为正式拥有者，不增加账本。文件被选为目标交付后，验收回执不能替代登记回执。

| 阶段、生产者与消费者 | 当前问题／重复判断 | 目标与保留边界 |
| --- | --- | --- |
| Resolver → task intent | operation 和文件清单冲突；未提供文件清单可自动生成 conversation 输出 | 必须显式声明现有 deliverables（可空）；分类独立；保留用户接受的前轮文件承诺。类型、数量、来源与格式准入继续核验 |
| task intent → canonical targets → Planner/Admission | 文件遗漏后只有自然语言目标，后续阶段不能确定性补造 | 由同一清单派生文件目标和登记义务；Planner 继续选方法，Runtime 继续生成身份和绑定；不按目标关键词或 Skill 目录猜测文件 |
| Execution → candidate | 内容验证可形成没有登记的文件声明 | 文件声明缺登记时回到现有生成结果完成登记；当前选中的完整正式输出继续使用已有自动登记路径 |
| Assessment → terminal | 只检查声明与文件内容，缺少独立的登记快照必要条件 | 候选提前指出登记缺口；正式提交重新检查同路径、摘要、长度的授权登记快照。两种评估模式遵守相同物理条件 |
| History / Desktop / Multi Runtime / data-agent | 当前 Resolver 测试生产者省略无文件清单 | 同步迁移当前测试生产者；canonical 持久化与已登记身份不变，历史读取不改写；旧 Resolver 省略形状直接诊断，不双读或静默回退 |

## 实施边界

- Resolver 模型 schema、字段修正和校验共用一个契约；answer/lookup/analysis/composite 均可有文件目标。文件生成仍要求执行入口，不改变权限。
- 登记继续由现有 `register_artifacts` 与 `ArtifactRegistrationService` 完成；目标选择、生成回执和精确版本校验保留。临时文件与未选文件不自动登记。
- 自动登记不再取决于候选工具界面开关。当前已明确选定的完整输出集，在真实回执提交后走既有登记 Action/Result；多候选、多版本、已有竞争登记等仍返回模型选择，不扫描目录推造交付意图。
- 候选与终态分别检查登记回执和授权快照。登记不代替独立业务验收，不更改历史 accepted 的读取解释。登记消除重复基础文件检查，但保留显式和可选的专业检查；登记列表按同路径、摘要和长度继承已有评估投影，不把另一工作区版本的结论赋给快照。
- 没有增加 Prompt 动态块、布局策略、供应商参数或工具。Resolver schema 改变会正常使工具前缀失效。
- 当前并行的模型传输计时修改保留。本修复不部署、重启或重放原 Run。

## 验证

证据目录：`verification/goal-artifact-registration-20261220/`。

| 验证边界 | 实际结果 |
| --- | --- |
| 内核全量 | `kernel-final.log`：2838 通过、8 跳过、0 失败；含上下文、历史、撤权、恢复、Chat/Responses 最终发送体及 Prefix Cache 契约 |
| 目标登记专项 | `goal-registration-final.log`：18 通过。覆盖上一轮 SVG 提议→“需要的”→缺清单原字段修正→分类不丢文件→登记→独立验收→快照下载；四种操作类别×两种评估×两种候选入口共16项，另2项验证多版本选择后补登记而不重生成 |
| Local Runtime 与桌面/云端相关消费 | `consumers-built-final.log`：152 通过。Local Runtime 全量、Desktop 产物面板、Multi Runtime 已登记快照归档及 Host 退役后读取、布局代理和运行设置。Node 26 原生 strip-only 无法加载 Local Runtime 既有参数属性，改用独立编译的当前 Local Runtime 完成验证，未改运行包 |
| data-agent 消费 | `data-agent-tests.log`：15 通过，覆盖产物承接、打包和已迁移时间输入消费。使用候选源码加载器，不替换安装内核 |
| Multi Runtime 工厂/重开 | `multi-host-final.log`：2通过，覆盖公共 Agent 工厂的真实 Run 和宿主重开时用户决定及当前协议的保留 |
| 产品类型检查 | 内核编译通过；Local Runtime、Desktop、Multi Runtime 产品源码、data-agent 产品源码均以候选内核声明通过。直接混合全量测试的类型检查仍含既有旧安装声明/源码引用和旧测试字段错误（`typecheck-multi.log`、`typecheck-data-agent.log`），不宣称这些全量测试类型检查通过 |
| 真实模型 | 合成隔离 Run `15ad09a5-c328-440a-8e60-96945eca8dd6`，模型 deepseek-v4.1-flash：首轮解析即建立 image 文件目标，0 解析拒绝；生成、验收、登记、候选、独立评估、终态及下载通过，无失败操作。SVG 4008字节，XML 根节点核对通过；未做视觉审美验收 |

真实模型共6次请求（1次解析、4次执行、1次评估），输入124154 Token、输出2771 Token。该次由模型主动登记，自动登记由16项完整 Runtime 回归覆盖；不将合成样本推广为生产成功率或缓存收益。结果见 `live/1797736980011/result.json`。

没有修改旧 Run 的正式事实、补登记原案例、安装、重启或发布。历史终态仍可读取；继续执行时不得把没有登记的旧物理验收当作新发布事实。

语义完整性仍由 Resolver 判断。显式空清单消除了省略导致的默认降级，不能保证模型永远正确理解用户要求；需要真实模型确认短回答承接场景的首次决策。
