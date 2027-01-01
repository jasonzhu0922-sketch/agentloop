# 视觉设计师 · design-agent

这是 Multi Runtime 的独立 AgentModule。使用平台账号、会话、模型、标准沙箱和文件交付。用户从工作区切换到「视觉设计师」后，在对话框里直接说明交付物即可。

| 设计工作 | 可直接试的需求 |
| --- | --- |
| UI 效果图 | 画一张 390 × 844 的展览预约详情页，突出主视觉、日期、余票和主按钮。交付一份可编辑的 SVG。 |
| 交互原型 | 做一个移动端海洋展预约原型，可选日期、人数、确认、返回修改。交付离线 HTML。 |
| 海报 | 为「海上来信」设计 2:3 竖版海报，留白放标题。给我一份分组 SVG 和一份 PNG。 |
| 插画 | 用 AI 生图做一张无文字的折纸帆船封面，白底，橙色船帆，正方形 PNG。 |
| 改稿 | 沿用上一稿的主视觉，保留标题和时间，只把主按钮换成深蓝，另存新版。 |

## 创作方法

- 简画、简笔画、插画、海报主视觉、静态界面和产品效果图，优先用管理端为该 Agent 绑定的生图模型。可以直接说「画一张北京天安门简画」。需要精确文字或品牌元素时，用生成图做底图，再单独排版。
- 图标和纯矢量源稿优先用 SVG。需要交互的原型用自包含 HTML、CSS 和 JavaScript。若另外需要原创位图，规划时可同时选择生图能力。
- 用户指定的制作方式、现有素材和外发限制优先。仅讨论、已有素材足够、只做排版或导出时，避免额外收费。未绑定生图模型时只能选择当前可用的方法。
- 偏好通过模块的首次决策和规划上下文提供。技能本身不附带生图工具，只有工作选中 `design.generate_image` 并获授权才可调用。模型名称和密钥由管理端维护。

## 技能来源与取舍

| 技能 | 上游与本地改动 |
| --- | --- |
| ui-ux-pro-max | [Next Level Builder](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6/.claude/skills/ui-ux-pro-max) 的色板与移动端规则 CSV 随包提供。参考 [Google Stitch design-md](https://github.com/google-labs-code/stitch-skills/tree/5f0a59a4b58fd4e1eac60b95447bfb8005412902/plugins/stitch-utilities/skills/design-md) 整理设计规范提取方法。无需 Stitch 账户。 |
| canvas-design | 依据 [Anthropic canvas-design](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/canvas-design) 和 [banner-design](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6/.claude/skills/banner-design) 改写主题构图、文案排版与多尺寸延展流程。 |
| vector-illustration | 原创 SVG 绘制方法，程序纹理部分参考 [Anthropic algorithmic-art](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/algorithmic-art)。不依赖 p5.js。 |
| frontend-design | 复用内核已有的界面视觉设计技能。 |
| design-export | 本地实现。通过 Skill 执行动作在标准沙箱里使用 sharp 按画板像素渲染 PNG。保留透明背景，拒绝覆盖和越界输出。 |

前三项是面向本平台改写的中文工作指导，未安装上游完整插件。固定版本、改动说明和许可见各技能目录。没有安装第三方可执行脚本、品牌模板或字体。SVG 中的位图保持位图。跨设备字体、CMYK 印前检查、原生 Figma 或 PSD 图层不在当前能力保证内。

## 部署

从 `apps/agentloop-multi-runtime` 执行 `npm run package:design-agent`，产物默认在 `data/design-agent/releases/`。目标路径必须能解析宿主的 `sharp` 和 `@zhujun/agentloop`，沙箱工具环境须声明 sharp。遵循[子 Agent 接入流程](../../../../docs/sub-agent-development-and-integration-guide.md#10-注册部署授权和启用)，使用模块 manifest、打包回执的时间和 inventorySha256 注册独立 Release、Runtime、存储域和服务身份。Host 的 modulePath 指向 inventoryPath。将 Host 追加到本机 AGENT_HOST_CONFIG_PATHS 并合入 AGENT_PLATFORM_CONFIG_PATH，保留已有 Agent。通过平台单独授予用户访问，不把 Report 的权限自动继承到新 Agent。

## 在管理端配置 AI 生图

1. 启用平台模型目录（`PLATFORM_MODEL_CATALOG_ENABLED=1`）。管理员进入「模型管理 → 生图模型」，填写展示名称、服务模型 ID、HTTPS Base URL 和 API Key。例如 `gpt-6.3-astra` 配合 `https://www.126token.com/v1`。服务地址填到版本路径，Host 会追加 `/responses`。
2. 「测试连接」查询 `GET /models`，不触发生图。部分网关未列出可直接调用的模型，列表只验证连接，实际生图以返回的图像文件为准。
3. 「Agent 管理 → 视觉设计师 → 模型」选择生图模型并保存。停用或切换后，下一次调用按最新绑定执行，已发往供应商的请求不会撤回。停用后仍可制作 SVG 和 HTML。删除模型前先解除所有 Agent 的绑定。
4. 编辑时密钥留空保留原值，填写新密钥即可轮换，更换服务地址需重新提供密钥。平台密钥文件需与数据库分开备份。模型绑定不改变用户对 Agent 的授权。

Host 只保留 `moduleConfig.kernelSkillNames` 等模块设置。升级旧包时先在管理端配置并绑定，再部署新包，移除旧的 `moduleConfig.imageProvider`。新包不会回退到本地密钥文件。生图模型与共享对话模型分开保存。Router 仅在核验部署、任务和用户授权后向受信任的执行 Host 提供当前绑定的凭据。模块、工作区脚本和管理页面不接收已保存的密钥。生图只发送画面描述，不上传工作区文件。

图像工具通过 Responses 流式接口调用 image_generation。仅解码成功的最终图片项可写入当前会话工作区，回传文件路径、像素、长度和摘要。生图可能计费，网络超时或中断后收费状态未知。工具本身不自动重发，执行模型仍可能另发请求。生成和注册分别核验，只有最终交付通过才算完成。

## 验证

- `npm run test:design-agent` 验证包完整性、装配、权限变化、真实沙箱导出与模拟生图流。
- `npm run typecheck` 核对 Multi Runtime 消费方。
- `node --env-file=.env scripts/verify-design-agent-live.ts` 在临时工作区运行虚构海报任务，会实际调用配置的对话模型。可用 VERIFICATION_MODEL_KEY 指定配置文件中的模型。该入口默认不接入收费图像工具，不改变正在运行的服务。
