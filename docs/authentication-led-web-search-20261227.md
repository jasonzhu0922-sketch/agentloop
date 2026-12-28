# Multi Runtime：按认证方式配置联网搜索（2026-12-27）

本记录替代上一版“服务协议 / 博查 BWS 分类”的实现说明。目标是让同一个 HTTP 搜索连接通过认证、请求参数和响应映射完整表达接口，不再由供应商名称选择运行行为。

## 当前结构与拥有者

| 内容 | 唯一拥有者 | 消费方式 |
| --- | --- | --- |
| 认证类型与 Key/SK | searchAuth、加密凭据字段 | 认证适配器只生成认证信息 |
| 地址、方法、请求头、查询参数、JSON body、超时 | searchEndpoint / searchRequest | Runtime 绑定 query/numResults 并发送 |
| 成功条件、数组路径、字段路径 | searchResponse | HTTP / 业务成功后按配置解析 |
| 保存版本、指纹、撤权与凭据留存 | 现有 IntegrationSettingsService | Host 使用前核验当前指纹 |
| 模型输入与搜索证据 | 既有 websearch、Action/Result | 模型仍只传 query/numResults，工具 schema 不变 |

管理页没有供应商或“服务协议”下拉框。选择认证方式后填写接口参数。切换认证不会自动换端点、请求体或响应映射。AK/SK 签名目前支持明确标注的 BWS HMAC-SHA256 协议；HMAC 算法同名不代表所有厂商采用同一待签名格式。

认证支持：无需认证、Bearer、指定 Header 的 API Key、指定查询参数的 API Key、AK/SK 签名。GET/POST、静态参数、动态 query/numResults 绑定、成功条件及结果字段均可配置。未配置 HTTP 端点时保留原来的内置百度/Bing 网页能力；内置引擎不决定任何 HTTP 接口的请求或响应格式。

共享 HTTP 适配器 search-http.ts 中已移除 searchProvider、BWS 请求默认值和 BWS 响应默认值。Multi Runtime 总是提供正式的显式请求/响应参数。原 Desktop/嵌入端尚未迁移的公网搜索 API 在原入口保留；显式 searchRequest 会绕过该入口的旧默认值，包含 GET 和相同域名的自定义接口。

## 已迁移的当前接口

用户接口为 https://bws.baocloud.cn/uss/apisearch。之前保存的是自定义 HTTP + BWS 认证，却没有响应映射；真实查询 AgentLoop 的响应含 45 条 result.searchResults，原解析器因此失败。

已按真实返回补齐独立的 response 配置：

```json
{
  "itemsPointer": "/result/searchResults",
  "titlePointer": "/title",
  "urlPointer": "/url",
  "snippetPointer": "/snippet",
  "success": {"pointer":"/code","equals":"200"},
  "errorMessagePointer": "/message"
}
```

这段配置与认证类型独立。对同一认证填写另一组请求/响应参数，也走同一执行路径；没有“选择 BWS 认证就猜响应结构”的规则。

## 一次性迁移与应用边界

- Router 启动前显式调用 migrateWebSearchConfiguration，将旧供应商默认值转换为正式参数并加密保存；常规 read/save 和 Host 均拒绝旧 searchProvider，未保留双读或静默回退。
- scripts/migrate-web-search-configuration.ts 是独立迁移入口，通过配置拥有者写入，并保留原密文备份。可带 expected endpoint 和 response JSON 精确修复已验证的配置；版本不匹配拒绝写入。
- 当前配置 revision 18 → 19，AK/SK 保留且不回显。备份为 data/private/web-search-pre-migration-18-1798358984407.json，内容仍为密文。
- Host 协商 search-http-configuration-v2；旧 Host 明确要求升级，不忽略新参数。
- Multi Runtime 的 WEB_SEARCH_PROVIDER 已退役，部署使用 WEB_SEARCH_AUTH / WEB_SEARCH_REQUEST / WEB_SEARCH_RESPONSE；无需认证并使用内置网页时，可用 WEB_SEARCH_ENGINE=baidu 或 bing。现有当前本机环境未使用退役项。
- Desktop/Local Runtime 的既有配置、内置能力和模型工具输入保持，未替换 data-agent 依赖。

## 验证证据

HTTP 搜索、配置迁移、Router→Host、撤权、凭据加密/重开及既有平台消费回归均通过。新增结构回归覆盖同一 body/response 在三种认证下不变、认证本身不补供应商映射、旧协议被拒绝、迁移只执行一次、自定义参数与内置引擎保留、显式 GET 不受旧主机名默认值影响。

真实 Chrome 验证通过：页面没有 search-provider、保存/刷新不回显密钥、填写参数后从 Host 测试、切换认证保留参数、自定义 GET 与映射、桌面/手机布局。

类型检查：候选内核构建、Multi Runtime、Desktop、Local Runtime 均通过；data-agent 用临时 paths 指向候选包检查通过，未安装或重启。

本机 Router/Host/Web 已按新协议重载。重载时旧 general-01 保持排空到端口释放，没有强杀其运行。正式配置服务确认当前设置无 searchProvider；从实际 general-01 的 /v1/integration-probes 使用保存后的凭据查询 AgentLoop：HTTP 200、status=success、返回 1 条、约 2203 ms。没有创建模型 Run；这项证据证明已保存配置和实际 Host 搜索可用，不扩大为报告业务或生产验收。
