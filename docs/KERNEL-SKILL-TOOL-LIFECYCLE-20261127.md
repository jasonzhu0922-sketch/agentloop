# Skill 工具生命周期：默认切换卸载，显式组合

日期：2026-11-27。本记录接续 [目录加载门槛](KERNEL-SKILL-TOOL-CATALOG-20261127.md)，替代其“累计保留已加载工具”的行为。

## 修复的契约

A 的工作完成、正常决策选择 B 时，B 成功加载并正式提交后，下一请求的目录只展开 B。失败、取消或提交被拒绝时不改变 A。卸载同步关闭尚未开始的旧动作执行入口；原 Result、领域回执、产物和评估使用记录仍然可追溯。

原实现的第一处缺口在 `collectSkillActivations`：所有成功加载都加入同一个按 Skill ID 累计的 Map，没有表达“历史曾加载”和“当前选择的工具集合”的区别。因而同一步骤使用 A 再加载 B，会使两套 schema 长期累积。

单次工具成功不能证明整个 Skill 工作完成。模型在正常行动回合选择切换或组合，内核只处理已提交的明确选择、版本、作用域和工具生命周期；不新增流程判断模型、业务状态机或任务完成猜测。

## 使用方式

默认切换：

```json
{"name":"B"}
```

显式保留还需要协作的 A：

```json
{"name":"B","retainSkills":["A"]}
```

保留项可以用当前 Skill 的准确 name 或 ID，必须在请求时已经激活且仍获授权；包/content/owner/Run/Plan/Step 继续匹配。省略 retainSkills 或传 [] 都表示只选择 B。不存在的、未激活的或已经卸载的 Skill 不能通过 retainSkills 重新取得工具；需要正常 load_skill 重新加载。重复别名也拒绝。

不新增 unload/confirm/discover 工具或额外模型轮。load_skill 本身仍负责加载确切说明，只在同一调用中携带工具集合选择。一般命令、文件、探索和报告工具继续按 Grant 提供，不随 Skill 切换全局关闭。

## 实现与提交边界

- `runtime/skill-activation.ts` 的 `deriveSkillLifecycle` 从原事件生成 active 和 loaded 两份可重建投影；前者决定当前目录，后者保留历史使用以供评估。
- 可信 loader 将新 Skill 身份及显式保留项解析为固定身份，不让模型填写 packageHash 等内部字段。成功 `tool.completed` 原子携带版本化 `agentloop.skillActivation/v1` 选择；仍需同 call 的成功 Result commit 与唯一成功终态。
- 只有正式成功提交才替换 active 集合；安装包、schema、命令执行器和证据链不做卸载重装。
- ToolRegistry 对 retainSkills 同时校验请求快照和执行前的当前投影。load_skill 沿现有独占调度运行，避免并行完成顺序决定最终选择。
- 请求中未展示的动作仍不能事后放行。已展示但排队中的 A 动作，如果前面的 B 切换已经提交，则执行前拒绝并记录 not_started；不取消已派发动作或重放未知效果。
- 恢复先应用历史的切换，再检查当前授权和版本。这样 B 被撤权或换包时，结果是当前没有合格动作，不会回退复活已卸载的 A。
- 旧的无生命周期 schema 记录不推断默认组合，也不兼容解释为新选择；正常重新加载当前 Skill 即可建立明确的新选择。

历史压缩、HIL 和重启继续使用同一事件派生。卸载不删除旧加载正文或领域证据；它们的常驻输入生命周期仍由现有上下文机制处理，不能借卸载工具抹除证据或未完成义务。

## 请求捕获与验证

普通和流式实际 ModelInvocation fixture 均覆盖 A → 使用 A → 切换 B → 拒绝旧 A 调用 → 使用 B → 切回 A。A/B 各3个动作，实际目录始终为“3个一般工具＋当前3个动作”，没有累计成6个 Skill 动作：

| 阶段 | Skill 动作数 | 全部工具数 |
| --- | ---: | ---: |
| 首次加载前 | 0 | 3 |
| A 加载及工作中 | 3 | 6 |
| 切换 B 之后 | 3 | 6 |
| 切回 A 之后 | 3 | 6 |

UTF-16 schema 字符分别为首轮8,334、A阶段10,710、B阶段10,725；差异来自 fixture 描述长度。详细请求序列见交付目录 request-metrics.json。显式组合测试则完整提供 A+B，需要时再通过默认切换释放其中一套，不永久裁掉任何动作。

最终验证：

- 构建、TypeScript 声明和 git diff --check 通过。
- 加载/呈现/生命周期55项通过；包含普通/流式切换、失败保留、显式组合、排队旧动作、重复/未激活保留、知识型 Skill、HIL、压缩、恢复、后继撤权/换包及原参数证据链。
- 432项相关回归通过，无新增失败。
- 完整 kernel 876项：871通过、3失败、2跳过。完整 unit 419项：418通过、1失败。
- 完整套件的4项失败维持原状：no_progress 错误码预期、两个应用v1 manifest fixture、TiDB profile migration旧断言。未通过放宽校验或兼容分支消除。
- 最终tgz在全新临时目录独立安装成功，禁用安装脚本及审计。安装后 smoke 验证 A→B 默认卸载、两次命令原值和单一 Result、无正文恢复、显式组合及 [] 释放。恢复前后目录与源码契约一致。
- 包内408个dist文件与冻结隔离构建逐字节一致。

没有真实模型同条件性能试验，不宣称耗时或 token 收益；工具数量/字符变化仅证明目录生命周期及输入结构变化。

## 交付与接入

目录：`outputs/skill-tool-lifecycle-20261127/`。

安装包：`zhujun-agentloop-0.1.0-skill-lifecycle-77136aab101e.tgz`。

SHA-256：`77136aab101ef2c6847a5c3d0bf4a322cb3b4e1345eb0bf24b5615ba7fc550ff`。

源 HEAD 为 `1f00fc44020b83f549ad324875f0e2ad83504ab2`；当前 dirty 工作区的冻结构建包含此前已有内核改动。确切源码/测试/脚本保存在 kernel-source-snapshot.tgz，源码树与逐文件 hash、验证及包一致性见 build-state.json。

RunService/runAgentLoop 消费者不维护另一份激活列表；正常调用 load_skill 即默认切换。多 Skill 协作由模型在同一调用中显式保留。低层自建调度宿主须使用同作用域正式派生的 skillActivations，并将 currentSkillActivations 回调接到同一正式投影，用于排队操作的执行前复核；不能把历史 loaded 集合作为当前 active 集合。

本任务没有替消费者安装、修改业务/语义目录或数据库，没有重启共享服务，没有提交、推送或发布。旧安装包保留为历史交付，本包为包含卸载语义的更新交付。
