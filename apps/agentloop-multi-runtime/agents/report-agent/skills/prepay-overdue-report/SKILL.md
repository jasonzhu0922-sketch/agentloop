---
name: prepay-overdue-report
description: 生成预付账款超期提示报告，按月和账套计算超期明细；多个账套按账套分别交付 DOCX；业务明细取数经本 Skill 声明的固定 Connector 接口完成。
---

本 Skill 由 report-agent 宿主运行。原始业务文档保存在 references/upstream-skill.md，原始计算脚本保留。

<!-- report-agent:planning-contract:start -->
规划契约：本 Skill 处理预付账款超期提示。请求需要单月 YYYYMM 期间，可按公司代码、公司名称或地区确定账套范围；已给出公司代码和期间时可直接生成，名称、地区或开放范围需要先由 ledger-directory 按该期间查询，再使用返回代码。正式报告是**每个账套一个独立 DOCX**，不是一个 DOCX 汇总多个账套；洞察为 JSON。多账套请求的交付目标数量必须等于账套代码数量：例如 companies=["1001","1301"] 必须建立两个独立终端目标（如 prepay-overdue-report-1001 与 prepay-overdue-report-1301），每个目标 expectedArtifactCount=1，并为每个目标提供独立用途绑定和 artifact acceptance。不得把多账套请求压成一个 expectedArtifactCount=1 的共享目标，也不得让两个 DOCX 复用同一个 targetId。ZIP 只是网页对已核验文件的下载打包，不是多账套正式交付目标。业务取数、超期计算、阈值和正文由本 Skill 的确定性入口完成，模型不得自行计算或补造金额。目录是前置事实，不是正式报告；名称不能用于猜测代码。已给出公司代码和期间时，取数与报告生成属于同一个交付叶；不要先生成候选文件再在另一个叶重复核验。
<!-- report-agent:planning-contract:end -->

1. 已给出账套代码和期间可直接生成；只给名称或地区时先选择 ledger-directory 获取期间目录，不按名称相似性猜测编码。仅对影响结果且目录不能解决的歧义请求 human loop。
2. 使用本 Skill 声明的报告生成动作，提交业务请求对象与新的报告输出路径，关联本次报告目标。
3. `generate` 参数为 `{"request":{"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"},"output":"@workspace/reports/唯一文件名.docx"}`。
   请求结构 {"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"}。DOCX 每次一个账套；多个账套分别执行并绑定各自目标，当前内核单次最多交付8个正式文件。统计 JSON 可包含最多20个账套。kind=insights 输出使用 .json，kind=code format=json，只交付统计 JSON 文件，不可声称已生成正式报告。预付报告每次限一个月份。
4. 报告目标 kind=document format=docx；统计目标 kind=code format=json。生成后按下述 Runtime 成果用途契约绑定当前版本。每个账套的文件按各自计划目标独立选择。 ZIP 是网页对已核验文件的下载打包，不是内核目标。
5. 有业务记录时，生成后必须取得实际文件当前版本的有效核验回执；已有有效核验可复用。status=empty 表示接口已成功核对但业务记录为 0，不是执行失败；此时宿主会生成明确标注“本期无业务记录、不是正式业务报告”的说明 DOCX，回答必须仍说明没有正式报告。partial/failed 如实报告，不宣称完成。dataMode=mock 时回答必须写“模拟数据，仅供演示”。保留 warnings（尤其 OLE 附件降级）。只能引用本次回执，禁止按 mtime 猜测历史输出。
6. 禁止执行原始 next_command 字符串、修改脚本/输入证据或自行创建业务数据。HTTP URL、鉴权和输出根由宿主配置。报告正文使用确定性业务函数；不得自行修改数值、阈值或模板规则。
7. 无网络接口时不会自动改用模拟数据；模式由宿主显式配置。

## 成果与证据要求

业务动作及参数以本包执行清单为准；具体执行能力与调用协议由当前 Runtime 提供。结构化业务请求保持原对象，不重复编码，不重建命令。正式文件须与本次交付目标关联，保留完整文件集及实际版本身份；已经生成的文件不因缺少关联而重复生成。复用当前版本已有的有效核验，内容变化后重新核验。只有来源证据、文件核验和最终语义评估均满足要求，才能声明完成；最终回复只包含用户可见结果和必要限制。
