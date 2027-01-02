# 专业 Agent 解耦后的实模认证

2027-01-02 · [迁移与离线验证](README.md) · [文件清单](migration.tsv)

## 版本与方法

- 在 main 先提交 `e335d61e`，从 Git 归档中提取工作区、脚本、示例与依赖清单，执行 `npm ci --offline --ignore-scripts --no-audit --no-fund`、`npm run build`、`npm run typecheck`。使用独立依赖和新数据库。未加载原工作树 dist 或并行编辑中的内核和 Skill。
- `76e7adb3` 让两份 Multi Runtime 实模脚本从宿主已登记的构建入口物化模块、校验库存、绑定 moduleRoot 并核对正式下载。`bb6ae2e5` 提取既有模拟 MCP 服务供 Report 复用。`de17f883` 修正新检出缺少默认 Skill 空目录的问题。`8fe6d726` 加入 Desktop 打包版实模复验脚本。各次运行按实际使用的脚本与版本说明，业务模块和运行内核相同。
- Design 库存 `e50905fc35cdc1c5e418174ee865ee426838c93730194931188380243d251d7d`，Report 库存 `a0d86d63b6e254928d670b4feef33052efb35ef9d2b20e4a749a81d66260b4da`。真实模型为本机默认 `deepseek-v4-pro`，走 Chat Completions。无真实生图、私有业务数据或用户登录。Desktop 使用测试账号与本地 HTTP 服务，实际打包的 Design、安装态模块入口、独立存储和真实模型。Multi Runtime 用隔离 Host dispatch 和真实执行器，未接入常驻 Router。
- 通过要求为 Run 完成、目标文件唯一且角色为 final、实际下载长度与 SHA-256 同时匹配文件元数据和登记版本。Desktop 还核验从通用助手请求同一下载路径返回 404。Report 另查模拟数据标识、两类 MCP 调用、下载包和金额。下载前的过程文件、手工检查和对照样本均不替代原题成功。

## 样本与结果

每行一次独立新 Run。耗时以各脚本计时区间为准。请求数仅统计完成的模型请求。Token 列依次为输入、输出、已报告的缓存读取，缓存读取已包含在输入中。

| 场景 | Run | 终态 | 秒 | 已完成请求 | 输入 / 输出 / 缓存读取 |
| --- | --- | --- | ---: | ---: | ---: |
| Report 旧测试环境 | `a4105b26-56c9-4192-a493-cf809f65d2ad` | failed | 6.8 | 2 | 13135 / 339 / 768 |
| Report 合成 MCP | `73645aeb-edf1-47a1-a08c-3954f1ab834b` | completed | 85.8 | 10 | 297434 / 2293 / 107264 |
| Multi 预约 | `1848546d-fd7e-4d80-b29c-95141366ee82` | failed | 163.7 | 17 | 849936 / 6671 / 309760 |
| Multi 预约复测 | `7f2d14e7-e811-4015-a5ff-3c6a8d91e9c3` | failed | 173.3 | 12 | 542940 / 7754 / 192512 |
| Desktop 海报 | `08df806c-09d2-4b77-adef-33609a5f9232` | failed | 240.9 | 8 | 306203 / 11789 / 46080 |
| Desktop 海报复测 | `c849a643-277d-4383-ab4b-8808945f1fb9` | failed | 95.1 | 7 | 268670 / 4010 / 39936 |
| Desktop 对照 | `dd8325f6-ccc8-47e2-93da-11e8f6bccbae` | cancelled | 233.7 | 1 | 9351 / 226 / 1280 |
| Multi 对照 | `b5fc1b32-910c-4683-9075-f5f1c91c7c35` | completed | 168.2 | 7 | 184276 / 5948 / 72192 |

## 失败与交付证据

1. Report 初次在正式准入报 `PLAN_NOT_ADMITTED`，缺少文件生产能力，没有业务动作。旧脚本采用 Python 内部 mock，缺乏 Skill 所需的原生账套和报表工具，且关闭了文件工具。改为复用 `verify-report-data-mcp.ts` 的两个本地 MCP 服务和合成上游，采用与业务回归相同的沙箱工作区文件授权。无私有账套、无生产 MCP。回归覆盖原生工具、正式 Result、空结果、撤权，未放宽生产准入。
2. Report 复测账套查询、财务查询各一次，使用两次 `materialize_result_json` 并经真实 Python 生成报告，登记后一份 DOCX 下载成功，41,350 字节，SHA-256 和登记版本 `0964c85349e074af5a794dafb206f96785a0b5b2f2564848ff28baca3ca6a1b2`。ZIP 完整性检查通过，正文与附表均为模拟华东公司 2026 年 9 月两笔 50,000 和 100,000 元，合计 150,000 元。最终回复标注模拟，文件中公司和供应商使用模拟名称。只验证合成案例。
3. 预约首轮目标为一份 HTML，首次检查拒绝第 5 步的文字断言，随后供应商 HTTP 429，终态 `MODEL_ERROR`。同题复测在 `conversation.turn.resolved` 中出现 HTML、JS、CSS 和 SVG 四个目标。成品 `demo.html` 已登记，源稿 `src/body.html` 缺少独立检查文件，两次登记被拒。最终 `STEP_NOT_COMPLETED`，没有 final 文件。
4. 对第二次预约 Run 的原始过程文件另用沙箱 Chromium 在 375×812 下复核 15 步，初始 1 人 48 元，加至 2 人 96 元，确认页、返回保留数量、再确认和成功页均通过。内容 SHA-256 `ac68b1a156f5e56fc63503b398e793c27a2eabff91cbdb3e0e4ba53ddc737487` 与登记版本一致，未改稿或改变 Run 状态。
5. Desktop 原题两次均把同一 SVG 海报解析成两份交件。首次三次登记，复测重复查看文件，两次都以 `STEP_NOT_COMPLETED` 结束。原题使用临时测试驱动，复用了 Desktop 测试登录、打包和下载接口。首次观察窗口约 240 秒，复测约 450 秒，两次都已得到失败终态。对照使用整理后提交的脚本。没有用新的装配分支或宿主特例规避交付约束。
6. Desktop 对照在 intent 阶段询问“《海上来信》的海报文案需要哪些文字内容？”，未开始制作。通过测试登录和当前请求接口确认后，取消该隔离 Run，没有代答。表中 233.7 秒含等待。之后让验收脚本在发现当前请求时结束无人值守样本并记录等待事件。此调整经脚本语法检查和打包交付、等待、取消接口 3/3 回归，未再调用付费模型。
7. Multi Runtime 对照返回 completed，正式下载 `haishang-laixin-poster.svg` 共 12,063 字节，版本与 SHA-256 均为 `4dda230353ca30966a1b57a9bdb4b87fee94d1b888995ec3d99ab4d4a132beda`。原始文件以 `<![CDATA[<svg` 开头，以 `</svg>]]>` 结尾。Python ElementTree 第 1 行解析失败，Sharp 报 XML 起始元素非法。该文件未通过可用性验收，未修改下载件。Run 终态与下载一致性不能证明格式有效。

实模脚本的退出码记录运行与下载检查。本次对原始 SVG 还单独执行了以下两项格式核验，两个命令均应成功才可进一步检查画面。`FILE` 为正式下载件绝对路径。从安装了工作区依赖的仓库根目录执行。

```sh
python3 -c 'import sys,xml.etree.ElementTree as ET; ET.parse(sys.argv[1])' "$FILE"
node --input-type=module -e 'import sharp from "sharp"; import assert from "node:assert/strict"; const m=await sharp(process.argv[1]).metadata(); assert.equal(m.format,"svg"); assert.deepEqual([m.width,m.height],[720,1080])' "$FILE"
```

**结论**　Report 通过这一项合成业务实模验收。Design 在两个宿主均未通过本轮端到端认证。同一库存已在两端加载，观察到的阻断点包括多余交件、澄清、限流和文件格式。样本不足以推断总体成功率，也无法据此确定这些行为由目录迁移引起。保留正式事实，不放宽核验。

## 复验入口

在干净工作区构建后，在本机环境中配置 `LLM_PROVIDER_CONFIG_PATH` 与该配置引用的模型凭据。Report 需要 `REPORT_MODULE_PYTHON` 指向具备依赖的虚拟环境，另需已有 shared-mcp 的 report-data-mcp 和同级 baowu-main-data-mcp，模拟数据来自打包模块。下列实模调用会产生费用，应按授权范围运行。

```sh
(cd apps/agentloop-multi-runtime && node scripts/verify-agent-module-boundary-live.ts)
(cd apps/agentloop-multi-runtime && node scripts/verify-design-agent-live.ts booking)
(cd apps/agentloop-desktop && node scripts/verify-design-agent-live.mjs)
export DESIGN_SVG_BRIEF='请交付一份 720×1080 的《海上来信》可编辑 SVG 海报，用分组的文字和几何剪纸图形表现夕阳、帆船与海浪。'
(cd apps/agentloop-desktop && node scripts/verify-design-agent-live.mjs)
(cd apps/agentloop-multi-runtime && node scripts/verify-design-agent-live.ts)
```

## 提交快照的离线复核

- 构建、类型检查、test:agents 19/19、Design 20/20、Report 26/26、Local Runtime 149/149、Desktop 279/279。新增 Desktop 脚本后重新核对依赖和独立装配 2/2。
- 首次从 Git 归档启动 Router 时，追踪的默认配置指定了被忽略的 custom-skills 目录。只提交 .gitkeep 并限定 Git 和 Docker 例外范围，保留自定义目录缺失时的正常校验。由修复提交补入这三项后 Multi Runtime 契约 109/109。断网 Docker COPY 测试确认空目录存在、模拟用户 Skill 被排除。未重新构建完整系统工具层。
- `node --test scripts/agent-boundaries.test.mjs packages/agentloop/tests/{artifact-registration,mcp-loader,kernel-drive,work-product-observations,goal-driven-contract}.test.ts` 为 83/84。仅 `goal-driven-contract.test.ts:43` 空 fileRequests 的意图诊断失败。另以重构前 `5ebe2d25` 的内核源码与原测试单独执行同名用例，复现同一失败。没有证据说明它和这次实模多交付目标具有同一根因。
- 本记录不覆盖并行未提交修改、完整客户端安装、真实账号权限、生产部署、生产数据库和真实生图。旧本地 overlay 基底的风险仍见迁移记录。未推送或重启常驻服务。
