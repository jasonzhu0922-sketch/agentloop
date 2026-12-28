# 原生图像输入：已确认缺口与独立变更边界

本次未实现原生图像消息。保存 PNG 的路径、hash、回执或 IPC Base64 均不表示模型已经看见图片。

证据：`packages/agentloop/src/runtime/contracts.ts` 的 `ModelMessage`（115 行起）将 user、assistant、tool content 定义为 string；`runtime/prompt-protocol.ts::toProviderMessage` 原样提交这些字符串；`runtime/models.ts::AiSdkModel` 再经 SDK 和 transport 转为 Chat/Responses。现有工作区图像文件及文件版本不自动产生授权的图像消息块。插件本轮返回 `nativeImageProvided: false`。

这项变更涉及 Result/文件版本读取、阶段 need/provision、内容预算、历史重建、持久化迁移、上下文呈现核对、所有模型适配器及 Multi Runtime 代理，超出首个浏览器插件的最小接线。按接入方案 3.3 节，本轮先交付证据和目标设计，未把图像旁路藏进插件提交。

目标结构：

1. 正式图像仍由已有 Result 与工作产物版本拥有。来源、版本、scope、selection、MIME、尺寸和权限从现有拥有者派生；不另建图像进度或证据账本。
2. 当前阶段需要图像时，由可信读取路径在使用时核验授权与版本，再产生类型化文本/图像内容块及来源映射。模型不重复填写账户、Run 或来源身份。
3. 模型消息改为统一类型化内容结构；同步迁移当前生产者、消费者与持久化数据，不保留两套可演化的模型事实协议。纯文本块保留现有行为和指令角色。
4. Chat 编码为原生 image content，Responses 编码为 input_image；代理协商图像能力。不能支持的模型/旧宿主须明确拒绝所需视觉工作，不能只发路径或静默降为文本。
5. 同时覆盖图像大小/分辨率预算、撤权后下一请求、历史重开与读回、精确 source mapping、稳定前缀布局及 HTTP 最终请求。诊断只记录计数、大小和来源范围，不记录图片、凭据或私有推理。

影响对象：内核、Desktop、Local Runtime、Multi Runtime 模型代理、data-agent。先完成共同契约的结构回归及真实供应商发送体核对，再验收纯图像网页或 PDF 视觉核验。此设计不授权通过单个浏览器接口扩写内核的领域逻辑。
