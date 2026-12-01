# hr-retirement-approval 修改指令

目标：用户说“完整退休材料包”时，生成其组织对应的 retirement 场景配置材料集。Skill 支持多个场景，不代表用户请求所有场景。

在 hr-agent 的 `skills/hr-retirement-approval/` 中修改：

1. `SKILL.md` 的 description 改为按用户所选业务场景生成已配置的人事表单或材料包；不要以并列能力清单暗示一个包必须包含所有能力。
2. 在现有 planning-contract 标记内明确：退休、辞职、在职证明、意外险为独立场景；“完整/全部”只约束用户所指场景的配置材料集；用户明确要求跨场景时才组合。保持摘要可直接被意图解析及 Planner 使用。
3. 正文给出场景解释和完整性依据：`configs/material_sets/<组织变体>.json` 中所选 scenario 的 materials。退休包不因 Skill 也能生成其他表单而自动增加那些表单；不把其他场景未生成写成当前包缺项。
4. 同步 `agentloop.skill.json` 的 identity.description（必须与 SKILL.md 完全一致）、`skill.yaml` 的 description / routing.capability_statement，以及 `agentloop.executors.json` 的执行器说明。保留已有 ID、触发条件、动作输入输出、授权和接口契约。
5. 不把内核工具名或执行命令写成业务要求，不更改脚本、模板、材料配置、来源身份校验、留空策略或人工签名边界。不得修改 data/skill-packages 中既有 Run 的只读快照。

验收样例：

- “请生成我的完整退休材料包”：仅 retirement 的已配置材料。本次复现对应 standard 配置，应是 3 份 DOCX、1 份 PDF、1 份 XLSX。
- “生成我的辞职材料包”：仅 resignation 的已配置材料。
- “开一份在职证明”：单份证明，不能扩成整个人事材料包。
- “退休材料包另外加在职证明和意外险”：保留用户明确增加的跨场景需求，不得缩回退休场景。
- “介绍这个 Skill 能做什么”：描述能力，不执行材料生成。

通过实际 Skill 加载、场景生成测试和真实模型的意图/Plan 检查验证。区分源文件修改、运行中服务是否重载、内核是否升级及端到端 Run 是否通过；不得仅凭健康检查宣称生效。
