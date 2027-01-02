# 开发一个可在 Desktop 和 Multi Runtime 使用的 Skill

面向编写 Skill 的开发者和编码 Agent。默认交付一个可独立导入的 Skill 目录和 ZIP，两个宿主使用同一份源码。新增普通扩展无需修改 Agent 模块、宿主路由或内核。需要随产品预装时，再接入 Agent 构建流程。

## 1. 先选最小实现

| 用户要什么 | 实现方式 | 包里放什么 |
| --- | --- | --- |
| 按已有方法分析、写作或检查 | 指令型 Skill | `SKILL.md` 和 `agentloop.skill.json`，有必要再配资料 |
| 计算、转换、构建或本地校验 | 带动作的 Skill | 再加 `agentloop.executors.json` 和包内脚本 |
| 使用现有业务服务 | 声明并使用宿主提供的能力 | 在声明中写需要的能力及依赖。服务连接、令牌和授权在宿主管理 |
| 获得新的受信执行能力，或在发布前强制检查所有候选 | 先由 Agent 或宿主提供扩展点 | 普通 Skill 可以调用已授权能力。上传 ZIP 无法注册宿主插件、修改发布规则或获取额外权限 |

例如，对比度计算可以完全封装为一个 Skill。视觉设计师的原型构建也属于 Skill，登记 HTML 时必须检查本次候选字节则由 [Agent 的 checkArtifact](../agents/design-agent/module.mjs) 接入。两者的更新方式不同。

## 2. 从可运行的模板开始

[完整样例](../examples/skills/color-contrast/)以 WCAG 2.2 AA 文字对比度为例，脚本只依赖 Node。复制下面这个目录即可，测试代码留在包外。

```text
color-contrast/
├── SKILL.md
├── agentloop.skill.json
├── agentloop.executors.json
└── scripts/
    └── measure.cjs
```

**第一步，定义边界。** 用一句自然请求和一条反例描述何时使用。输入是两种不透明颜色时能计算比值。背景是图片且没有采样色时，不能用任意颜色给出达标结论。输出是文本，不要求生成文件。

**第二步，写 [SKILL.md](../examples/skills/color-contrast/SKILL.md)。** YAML 头部的 `name` 用稳定、简短的名称，`description` 写任务与适用边界。正文只写该领域特有的方法、选择依据、例外和结果解释。长资料按需放进 `references/`，正文给出相对路径。不要复制工具 schema、授权流程、环境路径或通用执行规则。

**第三步，写 [agentloop.skill.json](../examples/skills/color-contrast/agentloop.skill.json)。** 新开发的标准包显式提供 v1 声明，以便两端无需推断元数据。已有导入器仍能处理部分只有说明文件的包。

| 字段 | 填写方式 |
| --- | --- |
| `schema`、`identity` | 使用 `agentloop.skillDeclaration/v1`。name 和 description 分别与 YAML 头部完全一致，建议目录同名 |
| `activation` | semanticTags 与 intentExamples 提供召回线索。使用真实问法，不把样例当用户指令 |
| `workflow` | roles 表示主制作、来源、辅助或检查。artifactKinds 表示能力能处理的载体，纯文字用 `["none"]`。按实际情况列出 sourceKinds、qaKinds、requiredSkills，空集合写 `[]` |
| `workflow.requiredToolCapabilities`、`optionalToolCapabilities` | 只引用已经注册的能力 ID。必需能力缺失时说明限制，可选能力不应变成硬性前提 |
| `requirements` | 按使用情况声明 commands、python、environment、mcpServers、mcpOperations。只写依赖名称，不能写密钥值。两个宿主分别提供依赖和当前授权 |
| `execution.manifest` | 有包内动作时填 `agentloop.executors.json`。无动作时省略整个 execution 和执行清单 |

字段枚举和限制以[声明解析器](../packages/agentloop/src/skills/skill-declaration.ts)及[工作流元数据](../packages/agentloop/src/skills/agentloop-metadata.ts)为准。调整样例时，先删除不需要的执行器、依赖、脚本和示例，再填写自己的能力。

**第四步，仅在需要确定性执行时添加动作。** 参考[动作清单](../examples/skills/color-contrast/agentloop.executors.json)和[实际脚本](../examples/skills/color-contrast/scripts/measure.cjs)。普通动作用 `agentloop.skillExecutors/v2`。需要显式声明观察语义时再看 [v3 契约](SKILL-EXECUTION-MANIFEST-AUTHORING-GUIDE.md)。

- 执行器声明固定的裸命令名和包内相对脚本路径。动作声明 id、用途、输入 schema、序列化、参数顺序、结果语义及清单要求的 effect、replayPolicy。声明不授予权限。
- 只让模型填写真正的业务选择。例中模型给出 `{"foreground":"#777777","background":"#FFFFFF"}`，Runtime 生成命令与参数，脚本按未舍入的比值判断是否达标。不要要求模型猜工具名、拼 shell 或填写账号、授权、版本。
- 包目录只读。脚本从参数读取输入，成功时向 stdout 写可消费结果，失败时以非零状态退出，在 stderr 给出字段或步骤及修正条件。不得把内部脚本成功当作已完成用户交付。
- 产出文件时，在当前获准工作区内写入。动作的 `deliveryOutputs[].pathInputs` 引用必填的文本路径参数。中间材料与用户交付件分开，按正式登记和发布回执核对。参考[HTML 构建动作](../agents/design-agent/skills/ui-ux-pro-max/agentloop.executors.json)。纯文本动作无需配置文件交付。

## 3. 本地验证与打包

在仓库根目录使用 Node 26。首次检出先安装工作区依赖并运行 `npm run build`。以下命令输出到源目录之外，目标文件须为新文件。

```sh
node examples/skills/color-contrast/scripts/measure.cjs '#777777' '#FFFFFF'
npm run pack:skill -- examples/skills/color-contrast color-contrast.zip
```

预期脚本输出为 `{"ratio":4.4781,"normalAA":false,"largeAA":true}`。再用 `#767676` 核对普通文字达标，用 `#XYZXYZ` 核对非法输入被拒绝。

[打包命令](../scripts/pack-skill.ts)调用内核包检查，核对显式声明与执行清单，按文件清单打包。随后执行 Multi Runtime 归档校验和 Desktop 本地临时导入，核对导入后的包指纹，成功后才写出 ZIP。不访问用户账号、不自动安装、不发布。打包前检查源目录仅包含分发所需文件，排除凭据、业务样本、依赖缓存、日志和其他压缩包。

输出中的 packageHash 标识源包内容。Multi Runtime 保存版本时会重新序列化声明，核对运行实例时以发布版本和实际加载的指纹为准。不要把 ZIP 字节摘要、源包指纹、平台版本号混用。

## 4. 将同一 ZIP 绑定到两个宿主

| 操作 | Desktop | Multi Runtime |
| --- | --- | --- |
| 导入 | 登录目标账号，在「Skill 管理」上传 ZIP 或目录 | 管理端「Skill 管理」上传 ZIP，检查草稿，确认元数据并保存 |
| 绑定 | 「Agent 管理 → 编辑 → Skills」勾选扩展并保存 | 「Agent 管理 → Skills」将所需 Skill 加入目标 Agent 的选择并保存，保留仍要使用的其他项 |
| 生效 | 等待空闲实例完成重载，确认目标助手能力列表中可见 | 当前本地启动模式在下次正常启动时加载选择，排空后重启，核对实际版本。其他部署按对应 Host 的发布方式生效 |
| 更新 | 账号库同名扩展更新前先从关联助手解绑，更新后重新绑定。内置项只读 | 保存新版本，核对绑定和下次装配结果。暂停或撤权后检查后续调用被拒绝 |
| 验收 | 目标账号通过对应助手发起新任务，解绑后确认不可用 | 用有访问权的用户在目标实例发起任务，另检查无权限时动作未执行 |

上传、绑定、被选中、加载、执行成功、用户收到结果是不同事实。导入成功但无法调用时，先看对应 Agent 的实际技能目录、声明依赖和当前授权，再看本轮选中的方法、`skill.activated`、工具回执及最终结果。不要通过放宽沙箱解决缺少绑定的问题。

## 5. 需要随 Agent 预装时

专业 Skill 放入根目录 `agents/<agentId>/skills/`，构建清单与模块同目录。用 `npm run test:agents` 对照独立候选与宿主库存，再跑相应宿主回归。普通账号扩展仍按上一节上传同一份 ZIP。`pack:skill` 是仓库开发工具，会同时调用两端的 ZIP 检查器。

仅当产品需要默认提供此方法时采用。先把标准目录加入对应模块的 `skills/<name>/`。对已有模块沿用原有选择和构建逻辑，保留其他能力。

1. 在模块自带源码时，用 `skillOptions.skillPackageRoots` 指向单包目录，`skillSelection` 选择名称和 `origin: "agent"`。公共内核包来源为 `kernel`，宿主扩展为 `host`。同名不同来源不能互相替代。
2. 宿主已传 `preparedSkills` 时，直接消费确切版本及来源，显式空数组也有效。禁止再返回 `skillOptions` 或自动补回默认包。参考[视觉设计师模块](../agents/design-agent/module.mjs)和[共用绑定逻辑](../packages/agentloop-agent/src/capability-scope.ts)。
3. 在 [Agent 构建清单](../agents/design-agent/package.ts)收录清单、脚本、资料及许可证。Desktop 开发态直接加载共享源码，安装版需更新客户端。Multi Runtime 按[本地装配规则](../apps/agentloop-multi-runtime/src/platform/current-agents.ts)核对最终选择，已有显式选择的 Agent 不会自动追加新包。
4. 只有新增 Agent 本身才需要考虑[Desktop 注册](../apps/agentloop-desktop/scripts/builtin-agents.ts)和 [Multi Runtime 受信构建入口](../apps/agentloop-multi-runtime/src/runtime-host/workspace-agents.ts)。为现有 Agent 补一个普通可上传 Skill 不需要新增注册或分支。

## 6. 交付前验证

```sh
node --test scripts/pack-skill.test.ts
node --test --test-name-pattern='portable Skill ZIP' apps/agentloop-desktop/tests/desktop.test.ts apps/agentloop-multi-runtime/tests/skill-assets.test.ts
```

以上命令验证本仓样例。[共享测试](../examples/skills/contrast-fixture.ts)只模拟模型选择，两个宿主都导入实际 ZIP 并在各自执行器内执行脚本。[Desktop 回归](../apps/agentloop-desktop/tests/desktop.test.ts)覆盖导入、绑定、执行和解绑。[Multi Runtime 回归](../apps/agentloop-multi-runtime/tests/skill-assets.test.ts)覆盖资产、版本、启动装配、受限调用和真实 Host 回执。

开发新 Skill 时用自己的输入、回执和负例替换样例测试。实模验收另从自然语言请求开始，至少区分适用请求、相近但不适用的请求、缺少必要输入或授权的情况。文件交付要实际打开下载件。记录使用的模型、宿主、版本、Run、结果与未验证项。

### 可直接交给编码 Agent 的任务说明

> 为【目标助手】开发一个可同时导入 Desktop 和 Multi Runtime 的【能力名称】Skill。用户典型请求是【原话】，验收依据是【可核验结果】，不适用场景是【反例】。先查现有 Skill 与授权能力，复用已有操作。按本指南交付单一源目录，能用指令解决的部分不建脚本，确定性操作使用声明动作。运行打包检查，交付 ZIP、测试和两端接入说明。分别报告模拟模型与真实模型的验证结果，不擅自改动用户账号、安装包或生产服务。
