# 视觉设计师 · design-agent

Desktop 和 Multi Runtime 共用本目录的 AgentModule、[打包清单](package.ts)和 [MCP 适配器](runtime/image-mcp.ts)。账号、授权、模型、沙箱和正式交付由各宿主负责。用户从工作区切换到「视觉设计师」后，在对话框里直接说明交付物即可。

| 设计工作 | 可直接试的需求 |
| --- | --- |
| UI 效果图 | 画一张 390 × 844 的展览预约详情页，突出主视觉、日期、余票和主按钮。交付一份可编辑的 SVG。 |
| 交互原型 | 做一个移动端海洋展预约原型，可选日期、人数、确认、返回修改。交付离线 HTML。 |
| 海报 | 为「海上来信」设计 2:3 竖版海报，留白放标题。给我一份分组 SVG 和一份 PNG。 |
| 插画 | 用 AI 生图做一张无文字的折纸帆船封面，白底，橙色船帆，正方形 PNG。 |
| 改稿 | 沿用上一稿的主视觉，保留标题和时间，只把主按钮换成深蓝，另存新版。 |

## 创作方法

- 简画、简笔画、插画、海报主视觉、静态界面和产品效果图，优先用管理端为该 Agent 配置的生图服务。可以直接说「画一张北京天安门简画」。需要精确文字或品牌元素时，用生成图做底图，再单独排版。
- 图标和纯矢量源稿优先用 SVG。需要交互的原型用自包含 HTML、CSS 和 JavaScript。若另外需要原创位图，规划时可同时选择生图能力。
- 用户指定的制作方式、现有素材和外发限制优先。仅讨论、已有素材足够、只做排版或导出时，避免额外收费。未配置生图服务时只能选择当前可用的方法。
- 偏好通过模块的首次决策和规划上下文提供。技能本身不附带生图工具，只有工作选中 `design.generate_image` 并获授权才可调用。管理员在 MCP 管理中配置凭据，SeekToken 决定实际生图模型。

## HTML 原型验收

构建器把 [PrototypeUI](skills/ui-ux-pro-max/scripts/ui.js) 随成品内嵌。页面可以直接声明前进、返回、弹窗开关，Skill 维护可见页和历史，业务数据与计算由源稿定义。可直接运行的最小示例见 [内置交互组件](skills/ui-ux-pro-max/SKILL.md#内置交互组件)。示例本身也参加打包和浏览器测试。已有普通脚本仍可独立运行。

修改源稿后构建到新路径，查看本次登记的结果。脚本回执包含成品坐标和可映射的 app.js 位置。点击失败时先看匹配数量、控件状态与弹窗遮挡，文本不符时核对断言节点和渲染数据。回执不回显页面异常原文。读取文件和改动辅助源稿不会让 Runtime 重验既有成品。

Multi Runtime 和 Desktop 共用 [ui-ux-pro-max](skills/ui-ux-pro-max/SKILL.md)。多状态原型优先选用其 `prototype.build` 动作。先写可验证的交互路径，再分开维护结构、样式和脚本。由 Skill 检查源稿并内嵌本地素材，输出新文件和同名测试用例。修订时沿用同一套源稿，保留旧成品。只有单文件的局部改稿可直接另存后登记。

视觉设计师在登记时用 Playwright 打开本次候选的同一份字节，禁用外网、下载和 Service Worker，使用独立 Chromium 沙箱。自动登记和主动登记都执行该检查。静态 HTML 检查首屏，有可操作控件时还要求验证状态变化。交互用例由执行模型根据需求写入同目录的 `文件名.html.check.json`，格式见 [原型 Skill](skills/ui-ux-pro-max/SKILL.md)。该文件仅供本次工作区检查，不作为用户交付件。只验证用例实际覆盖的路径，未覆盖的路径和视觉审美仍需独立判断。

更新内核或 Agent SDK 时同步构建依赖。在运行该视觉实例的系统用户下安装与锁文件匹配的浏览器，可在仓库根目录执行 `node node_modules/playwright-core/cli.js install chromium`。Linux 需非 root 用户及可用的 Chromium 沙箱。浏览器缺失时 HTML 登记会返回环境错误，其他格式不启动浏览器。没有为普通命令开放浏览器路径。用 `npm run test:design-agent --workspace agentloop-multi-runtime` 检查打包、浏览器和下载链路。

## 技能来源与取舍

| 技能 | 上游与本地改动 |
| --- | --- |
| ui-ux-pro-max | [Next Level Builder](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6/.claude/skills/ui-ux-pro-max) 的色板与移动端规则 CSV 随包提供。参考 [Google Stitch design-md](https://github.com/google-labs-code/stitch-skills/tree/5f0a59a4b58fd4e1eac60b95447bfb8005412902/plugins/stitch-utilities/skills/design-md) 整理设计规范提取方法。无需 Stitch 账户。 |
| canvas-design | 依据 [Anthropic canvas-design](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/canvas-design) 和 [banner-design](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6/.claude/skills/banner-design) 改写主题构图、文案排版与多尺寸延展流程。 |
| vector-illustration | 原创 SVG 绘制方法，程序纹理部分参考 [Anthropic algorithmic-art](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/algorithmic-art)。不依赖 p5.js。 |
| frontend-design | 复用内核已有的界面视觉设计技能。 |
| design-export | 本地实现。通过 Skill 执行动作在标准沙箱里使用 sharp 按画板像素渲染 PNG。保留透明背景，拒绝覆盖和越界输出。 |

前三项是面向本平台改写的中文工作指导，未安装上游完整插件。固定版本、改动说明和许可见各技能目录。没有安装第三方可执行脚本、品牌模板或字体。SVG 中的位图保持位图。跨设备字体、CMYK 印前检查、原生 Figma 或 PSD 图层不在当前能力保证内。

## 本地运行

使用 Node.js 26，在仓库根目录安装锁定依赖并构建公共包。以下平台命令在 `apps/agentloop-multi-runtime/` 执行。用 `npm run package:design-agent -- <新目录>` 指定候选路径，省略时输出到该工作区的 `data/design-agent/releases/`。

按[本地 Agent 与实例](../../apps/agentloop-multi-runtime/README.md#本地-agent-与实例)配置视觉助手。启动时自动核验模块和 Skill，视觉实例使用独立工作区和服务身份。执行环境须能解析 sharp 和 AgentLoop 依赖。通过管理端单独授予用户访问权限。

## 在管理端配置 SeekToken MCP 生图

1. 在「MCP 管理」中登记 `seektoken-image`，使用 `https://www.126token.com/v1/mcp`、Streamable HTTP、协议版本 `2025-06-18`、Bearer Token、420000 毫秒超时（本机慢速链路配置，含整图传输）。保持不受信任。SeekToken 会员和 Key 需要有效的 `image` 授权。只在密钥栏输入 Key。
2. 在操作能力声明中填写下方 JSON。「测试连接」验证握手和工具发现，不发起收费生成。
3. 在「Agent 管理 → 视觉设计师 → 配置」勾选该服务，在操作白名单中分别填写 `generate_image` 和 `get_image`（每行一个），保存。迁移时先确认没有在途任务，解除原来的生图模型绑定，保留加密条目。重启对应实例，确认同时发现 `generate_image` 和 `get_image`，用新消息验证。原有任务保留原调用记录。
4. 在「用户访问授权」单独维护可使用视觉设计师的账号。更改密钥或服务地址后重新加载对应实例，旧配置的后续请求会被拒绝。

```json
[{"toolName":"generate_image","capabilities":[{"id":"design.generate_image","category":"design","label":"AI 生图","description":"根据视觉简报生成一张图片。"}]}]
```

仅给生成操作声明业务能力。只读操作 `get_image` 由视觉设计师凭本次动作的原号调用，不单独分配给模型。启动时若报告一项操作未映射，核对其为该只读操作，并检查两个操作均已发现。缺少任一操作时生图不可用。

SeekToken 提供标准 MCP。视觉设计师对模型只暴露 `design_generate_image({prompt})`，通过平台 MCP 客户端调用远端 `generate_image`。生图模型当前由 SeekToken 固定为 `gpt-6.3-astra`。不再向模型并列提供原始付费工具。发现工具失败、网络中断或返回错误时不切换到直连接口重新生图。

### 职责和交付

- 公共 Host 提供 MCP 发现、调用、受控请求头、任务授权和正式产物登记。部署入口 [runtime-services.ts](../../apps/agentloop-multi-runtime/src/runtime-host/runtime-services.ts) 只为已登记的视觉设计师加载 [专用实现](../../apps/agentloop-multi-runtime/src/runtime-host/design/services.ts)。通用和 Report 直接使用公共加载流程。该实现随本机应用部署，和 Host 同进程，凭据不传入 Agent 模块、Skill 或模型。
- [动作绑定](runtime/image-action.ts) 在付费调用前持久化本次动作 UUID，绑定租户、用户、会话、Run、动作和当前服务配置。仅生成时注入幂等头。已存任务若配置版本不匹配则停止，不能自动换号或换 Key。升级前确认没有在途请求，旧版未完成动作保留原记录供核查。
- [生图调用](runtime/image-mcp.ts) 通过标准 MCP 客户端调用 `generate_image({prompt})`。即时完成直接读取 `ImageContent`。若返回 `running`、回执丢失或传输中断，调用同一服务的 `get_image({id})` 只读等待或重取整图。服务端每次最多等待约 25 秒。整次工具的内部时限仍为 570 秒，未收到完整结果时保留原号并停止。没有 REST 查单、分段下载、固定轮询间隔或收费重发。
- 核验回执归属、当前授权、原图长度与摘要后，由 [图像工具](image-tool.mjs) 解码、原子写入工作区，再通过 `register_artifacts` 登记。原图 base64、临时地址和凭据不会交给模型。直连异步 HTTP 代码仅由下方显式直连部署按需加载。
- 运行中的任务、已取得原图、已登记附件分别核验。查询与重下不触发新的推理。成图通常保留 24 小时，去重记录约 7 天。超时或状态不明时保留任务号，禁止换号重发。

## 已有直连部署的管理方式

以下步骤只适用于另行使用直连生图的部署。本机视觉设计师当前使用上面的 MCP 配置。

1. 启用平台模型目录（`PLATFORM_MODEL_CATALOG_ENABLED=1`）。管理员进入「模型管理 → 生图模型」，填写展示名称、服务模型 ID、HTTPS Base URL 和 API Key。例如 `gpt-6.3-astra` 配合 `https://www.126token.com/v1`。默认的 Responses 协议沿用版本路径并追加 `/responses`。选用「SeekToken 异步生图」时可填网关根地址或带 `/v1` 的地址。
2. 「测试连接」查询 `GET /models`，不触发生图。部分网关未列出可直接调用的模型，列表只验证连接，实际生图以返回的图像文件为准。
3. 「Agent 管理 → 视觉设计师 → 模型」选择生图模型并保存。停用或切换后，下一次调用按最新绑定执行，已发往供应商的请求不会撤回。停用后仍可制作 SVG 和 HTML。删除模型前先解除所有 Agent 的绑定。
4. 编辑时密钥留空保留原值，填写新密钥即可轮换，更换服务地址需重新提供密钥。平台密钥文件需与数据库分开备份。模型绑定不改变用户对 Agent 的授权。

Host 只保留 `moduleConfig.kernelSkillNames` 等模块设置。升级旧包时先在管理端配置并绑定，再部署新包，移除旧的 `moduleConfig.imageProvider`。新包不会回退到本地密钥文件。生图模型与共享对话模型分开保存。Router 仅在核验部署、任务和用户授权后向受信任的执行 Host 提供当前绑定的凭据。模块、工作区脚本和管理页面不接收已保存的密钥。生图只发送画面描述，不上传工作区文件。

### SeekToken 异步生图

1. 先确认 SeekToken 已部署专业服务接口和迁移 043、044。管理员为目标用户开通 `image`，API Key 选择跟随用户或明确包含 `image`。平台中视觉设计师的账号授权单独维护，不会因绑定模型扩大范围。
2. 先升级 Multi Runtime Router 和管理页面，再升级执行 Host 和设计模块。保留原 Responses 配置，确认目标会话使用新版本后在「模型管理 → 生图模型」中选择「SeekToken 异步生图」。如需保留旧账号配置，可单独新增模型再绑定。旧 Host 或模块不能接收异步任务的凭据。切换影响所有已绑定的 Agent，请避开在途任务。
3. 「测试连接」仅验证模型列表。真实验收需另行授权一次收费生成，核对任务号、请求号、PNG 摘要和正式产物。异步模式出错不会自动转向 Responses。若要切回，在处理完原任务后由管理员修改协议或绑定。

工具仍仅接收 `prompt`。视觉设计师在首次提交前把 UUID 写入受控 Runtime 存储，绑定租户、用户、会话、Run 和动作。发往 `POST /v1/services/image` 的 JSON 只有 model 和 prompt，UUID 用作 Idempotency-Key。授权、模型和 Key 在查询与下载时重新核验。回执丢失时用原 ID 查询。运行中每 3 秒查询一次。进程重开后，同一动作再次进入工具会先查原单，不会自行唤醒已结束的 Run。相同 Run 的其他动作重复同一简报会被拒绝。换 Run 或改写简报属于新请求，可能另行计费。

仅当 completed 或 partial 指向本任务的 content_url 时才下载。连接中断时可凭 Range 和 If-Range 续传，进程重启后从头重下原图。核对长度、SHA-256 和 PNG 全图解码后原子写入，再走 register_artifacts 及正式交付。回执保留 job.id、request_id 和已知 warning。出现 stream_incomplete_check_usage 时需核对网关用量。成图可取 24 小时，去重记录约保留 7 天，查询和重下不新增推理费用。

遇到 403 请核对两级权限和原 Key，409 检查同号参数，410 表示结果已过期或删除。failed、uncertain、查无原单、超时和校验失败均需先按任务号核实。不要自动换号、换 Key 或切换协议重新生成。

### Responses 流式生图

图像工具通过 Responses 流式接口调用 image_generation。完整的最终图片项即使缺少末尾换行，也会在流结束或异常时尝试解码。通过格式和像素校验后，工具先写私有临时文件，再一次性发布 PNG，回传文件路径、像素、长度和摘要。预览图和截断的数据不能作为成品。生成和注册分别核验，只有最终交付通过才算完成。

工具不自动重发收费请求。结果不明时，错误包含可用的 HTTP 状态、已收响应字节数、最后识别的事件及允许公开的网络错误码。当前工具实例会拦截同一用户、Run、工作区和相同简报的并发提交及不确定结果后的重复提交，仅保存最近 1024 条不确定请求的摘要。这个保护不跨 Host 重启、跨 Run 或识别改写过的简报。收到明确的鉴权拒绝可在修正授权后重新调用。

该流式路径使用 store=false，未提供重新读取图片的接口。网络中断时尚未收到的像素无法在本地续传。先向用户报告收费状态未知，核对原单后由用户决定是否重新生成。

## 验证

- `npm run test:design-agent` 验证包完整性、装配、权限变化、真实沙箱导出与模拟生图流。
- `npm run typecheck` 核对 Multi Runtime 消费方。
- `node --env-file=.env scripts/verify-design-agent-live.ts` 在临时工作区运行虚构海报任务，会实际调用配置的对话模型。可用 VERIFICATION_MODEL_KEY 指定配置文件中的模型。该入口默认不接入收费图像工具，不改变正在运行的服务。
- 在 Multi Runtime 目录给上述命令加 `booking` 或 `approval` 参数可分别实测预约、审批。每次实际调用模型，默认取配置的 defaultModelKey。脚本记录执行轮次、登记、错误和用量，成功后从 Host 下载正式 HTML 到临时目录。另用独立操作核对业务流程。请勿用脚本退出码代替业务验收。
