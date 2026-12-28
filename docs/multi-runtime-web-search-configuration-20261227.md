# Multi Runtime 搜索配置扩展实施记录（2026-12-27）

本记录是第一版实施经过；当前已按用户纠正移除供应商分类，见 [按认证方式配置的最终记录](authentication-led-web-search-20261227.md)。

## 交付范围

Multi Runtime 管理页、Router 加密存储、Host 下发、环境变量配置及实际搜索均已接入扩展后的共享 HTTP 搜索契约。Desktop 仅做既有行为回归，本轮未增加其设置界面。未保存用户真实密钥、替换线上配置、重启或发布服务。

本轮保持现有搜索连接字段并添加可选项，旧配置无需转换或双写。新选项在同一配置对象、同一解析器和同一执行路径中生效，没有新增旁路工具或模型决策。searchProvider 新增 bocha-bws/custom；配置变更仍进入原 revision/stamp 与调用前撤权检查。

## 事实与职责

| 内容 | 正式拥有者 / 消费路径 | 本轮处理 |
| --- | --- | --- |
| 搜索连接字段、参数绑定、响应映射 | 内核 tools/search-http.ts | 一份类型和验证器，应用直接复用 |
| 用户配置、加密 AK/SK、版本与指纹 | Router IntegrationSettingsService | 延用现有存储和审计，只返回凭据配置状态 |
| 实际目标、日期、nonce、请求体摘要、签名 | Host 调用的共享 HTTP 搜索适配器 | 每次请求确定性生成 |
| 搜索词、请求结果数量 | 既有 websearch 输入 | query/numResults 不变，密钥及参数模板不进入模型 schema |
| 搜索结果与证据回执 | 既有 Action/Result 和 websearch 返回 | BWS 正确归一化，按请求数量裁剪，保留 backend 和来源回执 |
| 连接测试 | Router → 选定且已认证的 Host | 与任务使用同一 createWebTools 路径，无临时脚本旁路 |

## 使用方式

管理页入口为 /admin/search。选择“博查 BWS（AK / SK）”，默认端点为 https://bws.baocloud.cn/uss/apisearch，填写 AK 和 SK。连接测试使用当前草稿，可在保存前验证；保存后按现有部署流程重启对应 Host 加载。已有旧 Host 不支持新配置时明确拒绝，要求升级，不默默忽略字段。

最小 BWS 配置：

```json
{
  "enabled": true,
  "searchProvider": "bocha-bws",
  "searchEndpoint": "https://bws.baocloud.cn/uss/apisearch",
  "searchApiKey": "<AK>",
  "searchSecretKey": "<SK>"
}
```

默认请求只发送 query，默认响应检查 /code 严格等于字符串 "200"，从 /result/searchResults 读取。HTTP 200 业务失败、缺失数组或错误字段类型直接失败；合法空数组才表示零结果。网关本次样本未按 count 减少条数，Runtime 对输出做本地裁剪。

高级配置可填写以下可选字段：

- searchAuth：none、bearer、api_key_header、query_parameter、bws-hmac-sha256；命名认证的字段为 name。Key 统一来自 searchApiKey，SK 来自 searchSecretKey。
- searchRequest：GET/POST、静态 headers、query、JSON body、timeoutMs（1000–120000 毫秒）。探测仍保持现有最多 10 秒的搜索请求边界。
- searchResponse：itemsPointer/urlPointer，及可选 titlePointer/snippetPointer、success（pointer/equals）、errorMessagePointer。路径使用 JSON Pointer。
- 模板动态绑定为 {"binding":"query"} / {"binding":"numResults"}；其他 JSON 值按静态参数传递，不执行模板脚本。GET 无 body；BWS 当前只支持 HTTPS POST、不带查询参数的已验证签名形态。

例如自定义 POST 搜索：

```json
{
  "enabled": true,
  "searchProvider": "custom",
  "searchEndpoint": "https://search.example/api",
  "searchAuth": {"kind":"api_key_header","name":"X-API-Key"},
  "searchApiKey": "<KEY>",
  "searchRequest": {
    "headers": {"X-Region":"baowu"},
    "body": {
      "text": {"binding":"query"},
      "limit": {"binding":"numResults"},
      "freshness": "NO_LIMIT",
      "summary": false
    },
    "timeoutMs": 30000
  },
  "searchResponse": {
    "itemsPointer": "/result/searchResults",
    "titlePointer": "/title",
    "urlPointer": "/url",
    "snippetPointer": "/snippet",
    "success": {"pointer":"/code","equals":"200"},
    "errorMessagePointer": "/message"
  }
}
```

这些字段属于真实上游参数，具体名称和有效值仍按目标接口填写。BWS 使用 NO_LIMIT，公网 Bocha 原有 noLimit 不变。不要把 SK 或完整签名放入静态 Header；生成的认证头不允许被普通 Header 覆盖，搜索请求禁止自动跟随重定向。

部署模式可使用 WEB_SEARCH_PROVIDER=bocha-bws、WEB_SEARCH_ENDPOINT、WEB_SEARCH_API_KEY、WEB_SEARCH_SECRET_KEY；可选 WEB_SEARCH_AUTH / WEB_SEARCH_REQUEST / WEB_SEARCH_RESPONSE 为 JSON 字符串，与管理页消费相同契约。已保存统一配置时仍由 Router 配置拥有者生效，部署环境不覆盖它。

## 凭据与变更行为

AK/SK 同目标留空可保留；改变服务、端点或认证类型/名称后须重新提供所需凭据。切换服务预设时，页面清空当前草稿的凭据和旧协议高级覆盖值，避免新协议误用旧参数。改为无需认证后清除持久化凭据。

管理响应与审计不返回 AK/SK；探测和执行错误对原始、URL 编码及 JSON 转义的凭据、签名及认证头做脱敏。旧 Host 的下一次调用在 stamp 不匹配时拒绝，即使该 Run 曾命中过旧搜索缓存。共享缓存同时绑定连接配置，轮换密钥和请求参数后不复用旧结果。

## 验证与边界

- 内核 HTTP 搜索及既有 Web 工具回归：31 项通过，覆盖签名字节、nonce、模板、HTTP 200 业务错误、空结果/未知形状、本地裁剪、缓存配置隔离、禁止重定向及既有 Bocha/网页读取行为。
- Multi Runtime 配置、Router/Host、探测和既有平台集成：第一轮 22 项通过；包含加密 SQL 重开、同目标凭据保留、AK/SK 轮换、Host 能力检查和立即撤权。
- 真实 Chrome 管理页回归通过：保存 BWS、刷新不回显、Host 草稿测试、自定义 body/GET/响应映射、错误 JSON、桌面及手机布局。截图在 docs/verification/web-search-http-20261227/。
- 改后的 Host probeHostIntegration 真实调用用户指定 BWS 接口成功：HTTP 搜索成功、返回 1 条、约 2424 ms。未创建模型 Run；这证明实际 Host 搜索入口可用，不代表生产服务已升级或真实模型端到端验收。
- 候选内核构建通过；Desktop 和 Local Runtime 类型检查通过，相关既有搜索配置回归 9 项通过。
- data-agent 通过临时 TypeScript paths 将内核类型指向本次候选包检查通过；未安装候选依赖或重启其服务。
- Multi Runtime 整体类型检查第一轮通过。后续复查时，工作树中的并行改动移除了 AgentRegistry.registerLocalLatestRelease，但旧 platform-integrations.test.ts 仍有三处调用，导致整体检查失败；本轮没有修改这项无关功能。搜索改动的源代码及相关测试另行检查，最终结果见下方补充记录。

### 最终补充

最终候选内核构建及搜索词绑定/模型工具定义回归通过（11 项）；受影响内核、Multi Runtime 搜索与浏览器组合回归 39 项通过，既有 Desktop/Local Runtime 搜索回归 9 项通过。源码、搜索测试的独立类型检查通过；最终再次运行 Multi Runtime 整体类型检查也已恢复通过，前述并行方法引用不一致不再是当前阻塞。git diff --check 通过。

高级请求必须保留 query 绑定，防止自定义 body 或 GET 查询意外丢失模型传入的搜索词。确认 BWS 与默认配置的模型工具定义一致，连接配置和凭据不进入模型工具 schema。手机截图已经检查，认证字段显隐与高级编辑区布局正常。
