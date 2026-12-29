# 宝武官网首页截图：真实验证与失败样本

最终已交付 `https://www.baowugroup.com/home` 的真实首页首屏，2880×1826 PNG，2,840,428 字节。通过 Desktop 账户宿主的隔离 Local Runtime 使用现有百炼 DS flash 操作专用 Chrome，随后从正式产物接口读回并解码、核对 hash/登记版本，再人工检查实际像素内容。原 Desktop 数据仅作为模型配置只读来源，没有复制密钥或个人 Chrome profile。

最终文件：`verification/browser-use-20261228/baowu-homepage-ready/baowu-homepage.png`。

SHA-256 / 登记版本：`b94f928d98d1e6425078a0723b9bcb1b1d6c2b4ba444d4a04dae8d2d529ba362`。

## 全部尝试

| Run | 正式终态 | 独立业务结果 |
| --- | --- | --- |
| `2b09e66c-b4fc-44c9-a0d8-48f86e6c7f0c` | failed / STEP_NOT_COMPLETED | 无头 Chrome 收到网站安全拦截页，未作为首页交付 |
| `7214d2b2-f209-4fcc-909f-a719226efe3b` | failed / CAPABILITY_UNAVAILABLE | Resolver 将验证措辞“已授权的浏览器工具”误列为必需 tool_source；实际已选择 browser 能力且插件已连接，尚未执行浏览器工具 |
| `257f08ea-fe34-4c86-999a-52fd589018d2` | completed | 使用自然语言原始任务、有界面 Chrome 已访问官网，但截图只有蓝底 Logo 加载画面；正式 completed 状态保留，外部业务验收标记失败 |
| `d4c68e42-309c-4f3c-a62c-bf5a93a136ab` | completed | 把实际图片复核发现的加载画面缺口作为新事实交回执行；等待文档完成、继续观察并滚动触发内容，返回顶部后取得实际导航与轮播首屏，登记、交付和读回验证通过 |

最终一轮耗时 16.670 秒，17 次模型请求（首轮 1、执行 15、审阅 1），15 个工具调用，0 次工具/模型错误；输入 426,448、输出 1,500、缓存读取 81,920、未缓存输入 344,528 token。四轮合计 40 次模型请求、862,498 输入、4,220 输出 token；不能仅统计最后成功样本。

站点从初次 document_complete 到实际业务正文出现仍有延迟。原始截图 Run 在 readyState=interactive、正文为空时过早截图；后续即使 readyState=complete，正文也曾仍为空。因此不能将 document_complete、PNG 可解码、文件登记或终态 completed 当作首页已正确截图的充分证据。

这次补做的是外部发现缺口后的定向修正，不代表通用渲染就绪与来源误分类问题已修复；未给内核增加宝武域名、页面文本或等待时间特例。两个问题应分别回到执行证据/验收及 Resolver 所属契约继续处理。原生图像输入仍未接入，当前百炼模型未收到 PNG 像素。

## 实施调整与验证

专用 Chrome 默认窗口设为 1440×1000；系统实际视口为 1440×913，有界面 Retina 模式输出为 2880×1826。保留静音与用户手势播放策略。浏览器工具原有回归 9/9 通过，日志位于 `baowu-homepage-ready/plugin-regression.log`。未修改内核、授权规则、指纹、User-Agent 或证书校验以绕过站点防护。

各尝试的脚本、正式事件投影和摘要保留在对应验证目录；`baowu-homepage-attempts.json` 汇总全部结果。最终截图已核对可见 BAOWU 标识、顶部导航、真实首页轮播横幅；先前 Logo 图片仅作为失败证据保留。

本机启动路径与命令已补入插件 README，明确需要进入独立实现工作树；主工作树没有新增包构建脚本。
