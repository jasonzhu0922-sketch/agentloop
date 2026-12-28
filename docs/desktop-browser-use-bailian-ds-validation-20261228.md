# 百炼 DS · Desktop 本地 Runtime 实模验证

结果：通过一次完整的通用网页操作与 PNG 文件交付验收。

## 真实调用与验证范围

- 模型来自现有 Desktop 账户保存的“阿里云百炼 → 百炼 DS flash”，公开键 `local:deepseek4.1`，供应商模型 `deepseek-v4.1-flash`。
- 通过现有 `LocalModelConfigurationStore.resolve` 与加密 secret store 在进程内取得模型配置，再由标准 `LlmProviderRegistry` 创建适配器；未输出、复制或重新配置密钥。
- 入口为 Desktop 的 `DesktopAccountManagers`，通过其 manager 的 `restartRuntime`、`runtime.startRun`、`runtime.artifacts`、`runtime.readArtifact` 执行。使用隔离验证数据目录，原 Desktop 账户数据库以 SQLite readOnly 打开，未修改原配置或历史。
- 本轮验证的是 Desktop 宿主及其 Local Runtime 的真实后端消费路径。UI 提交流程沿用上一轮独立 UI 回归，本轮实模任务由受信宿主接口提交，未在现用 GUI 会话中提交。
- 浏览器为用户授权的专用测试 Chrome，仅访问本地夹具网页。没有使用日常 Chrome、真实业务登录态或业务数据。

## Run 与实际结果

Run：`82133e81-7a91-4ddb-9fbd-b1674b139388`；Runtime：`desktop-default`；终态：`completed`。

用户任务要求：打开本地网页，在“测试值”输入框填写 `DS-BROWSER-VERIFY`，点击确认，重新观察页面回执码，保存 viewport PNG 并交付文件。限定使用浏览器工具，不以命令、HTTP 客户端或文件读取代替网页交互。

模型实际调用：

1. `browser_open_tab`
2. `browser_observe`
3. `browser_fill`
4. `browser_observe`
5. `browser_click`
6. `browser_observe`
7. `browser_screenshot`
8. `register_artifacts`

本地服务实际收到填写值及确认请求，返回随机回执 `OK-55E7D8E3`；此回执未事先放入任务提示。模型最终回答与页面回执一致。正式历史包含 `tool.completed`、产物登记、`terminal.delivery_committed` 与 `run.completed`；没有工具/模型失败或 Recovery。

## 文件与正式交付核验

- 文件：`browser-verification.png`，PNG，756 × 469，37,004 字节。
- SHA-256 / 正式登记版本：`dc4c282d975a4b40a33ff6cc3c51e222e73c7078629274f1f786be96cf43fbb4`。
- 文件修订：`rev_beaaf48a886e45bc913d32349e42ce34`；产物角色 `final`，登记状态 `registered`，交付状态 `committed`，绑定目标 `output-1`。
- 关闭并重开同一验证 Desktop 宿主后，通过 Local Runtime 的 `readArtifact` 重新读取登记产物；读回字节、大小、hash 与登记版本一致，PNG 经 Pillow 实际解码通过。读回过程禁止调用模型，没有再次执行浏览器动作。
- 原登记视图的 file verification 标记仍为 `unverified`；本次后续读回与解码是独立验证证据，未回写或伪造原 Run 的核验标记。
- 截图范围为 viewport，保留真实窗口尺寸；不把它解释为整页/PDF 单页完整截图。`nativeImageProvided: false`，本轮证明 DOM 操作及文件交付，没有证明模型原生视觉输入。

## 完整 Run 开销

| 项目 | 实测 |
| --- | ---: |
| Run 耗时（正式首尾事件） | 10.940 秒 |
| 模型请求 | 11 |
| 首轮理解/方法选择 | 1 |
| 执行 | 9 |
| 审阅 | 1 |
| 输入 token（含缓存） | 212,312 |
| 输出 token | 981 |
| 缓存读取输入 token | 44,032 |
| 未缓存输入 token | 168,280 |
| usage 覆盖 | 11/11；上述四项字段均完整报告 |
| 工具/模型失败 | 0 |

这些数字来自本次正式 `model.request.completed` 事件，只代表该模型、该配置和这个本地网页任务；不是跨场景质量或成本结论。

## 可复核证据

目录：`verification/browser-use-20261228/live-bailian-ds/`。

- `verify.mjs`：真实模型与 Desktop 宿主执行程序。
- `summary.json`：终态、工具调用、实际夹具回执、正式产物、完整 usage 与读回核验。
- `events-projected.json`：正式事件的有界投影，仅保留类型、工具结果与 usage，未保存模型私有推理、完整模型请求或密钥。
- `readback.mjs`：通过 Desktop 本地 Runtime 正式产物接口读回；模型创建入口在该程序中明确禁止。
- `browser-verification.png`：从正式登记版本读回的实际交付文件。

现用 Desktop 服务未运行，本次未更新其安装包或启动原数据目录。隔离验证宿主、测试 Chrome 与本地夹具服务均已关闭，Run 与产物保留在验证目录。普通 Chrome 附加、原生视觉、离线发行包及 PDF Skill 的其余边界保持原实施记录。
