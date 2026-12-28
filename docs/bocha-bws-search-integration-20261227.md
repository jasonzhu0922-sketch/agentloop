# 博查 BWS 网关调用验证与联网搜索配置扩展建议

后续 Multi Runtime 改造已实施，见 [实施记录](multi-runtime-web-search-configuration-20261227.md)。下文保留改造前的探测和设计依据。

日期：2026-12-27。范围：用户指定接口的真实只读搜索、当前源码契约检查；未修改内核、保存线上配置、重启服务或部署。本文及脚本不包含真实密钥。

## 实测结论

目标为 `https://bws.baocloud.cn/uss/apisearch`。本机 Node.js v26.0.0 和系统 curl 可在正常证书校验下访问；Python 默认 SSLContext 握手失败，不能据此判定服务不可用。

| 请求 | HTTP / 业务码 | 结果 |
| --- | --- | --- |
| 未鉴权 GET | 401 | `Missing Authorization` |
| 当前内核同形 POST：Bearer AK、Bocha 公网参数 | 403 | 网关拒绝 |
| BWS 签名 POST，仅 `query` | 200 / 字符串 `200` | 成功返回 `code/message/result` |
| BWS 签名，公网 `freshness=noLimit` | 200 / 字符串 `1000` | 枚举解析失败，不能按空结果处理 |
| BWS 签名，`count=1,freshness=NO_LIMIT,summary=true` | 200 / 字符串 `200` | 约 5.3 秒，223537 字节，47 条结果 |
| BWS 签名，`count=3,freshness=NO_LIMIT,summary=false` | 200 / 字符串 `200` | 约 3.5 秒，223537 字节，47 条结果 |

两条成功参数组合的结果数量和响应字节数相同，只能说明本次样本未观察到 count/summary 的预期变化；不能认定所有参数始终被忽略。接入端必须本地限制输出数量。首条为中国宝武官网。当前源码 `normalizeSearchPayload` 直接消费真实成功响应时返回 0 条，说明响应协议也不兼容。

服务的错误响应列出了 freshness 可选值：`ONE_DAY / NO_LIMIT / ONE_YEAR / ONE_MONTH / ONE_WEEK`。本轮仅实测了 `NO_LIMIT` 成功及 `noLimit` 失败；未验证其他枚举的过滤效果。

## 已验证的调用方式

POST JSON 最小请求：

```json
{"query":"中国宝武"}
```

对最终发送的 UTF-8 请求体字节计算 `Content-MD5 = Base64(MD5(body))`。待签名字符串由以下五项按换行连接，末尾不额外追加换行：

```text
Content-MD5
application/json
X-Date
SignatureNonce
/uss/apisearch
```

`X-Date` 为当前 GMT HTTP 日期，`SignatureNonce` 为每次请求新生成的 UUID。签名为 `Base64(HMAC-SHA256(SK, 待签名字符串))`。请求头：

```text
Content-Type: application/json
charset: utf-8
Content-MD5: <body digest>
X-Date: <current GMT date>
SignatureNonce: <new UUID>
Version: V1.0
SignatureMethod: HMAC-SHA256
SignatureVersion: V1.0
Authorization: BWS <AK>:<signature>
```

签名完成后不能重新格式化或修改请求体。签名路径取 URL pathname。当前验证地址不带查询参数，带查询参数的规范化签名规则未验证。鉴权实现参考本机已有 baowu-super-agent 的 `bocha_gateway_search.py`，再以本次真实调用确认。

成功响应结构：

```json
{"code":"200","message":"成功!","result":{"searchQuery":"中国宝武","searchResults":[{"title":"中国宝武钢铁集团有限公司","url":"https://www.baowugroup.com","snippet":"...","publishedAt":"...","siteName":"...","siteIcon":"..."}]}}
```

先核验 HTTP 状态和业务码，再读取 `result.searchResults`。不要把未知结构、业务失败或缺字段当成成功零行。

可复用探测脚本为 `scripts/probe-bocha-bws.mjs`，仅使用 Node.js 内置能力，密钥从调用环境获取：

```sh
# 在当前终端安全提供 BOCHA_API_KEY 和 BOCHA_SECRET_KEY 后运行；不要写进仓库。
export BOCHA_BASE_URL=https://bws.baocloud.cn
export BOCHA_ENDPOINT=/uss/apisearch
node scripts/probe-bocha-bws.mjs 中国宝武
```

脚本仅发送最小 query，输出 HTTP/业务码、耗时、响应字节数、上游数量及前三条标题/URL；不输出原始响应、签名或密钥。脚本不注册为 Agent 工具，也不改变运行中的配置。

## 当前配置链路的限制

- 内核 `packages/agentloop/src/tools/web-tools.ts`：只有 searchProvider/searchEndpoint/searchApiKey；鉴权固定 Bearer；Bocha 固定 freshness=noLimit、summary=true；只识别若干内置响应形状，没有 BWS 的 result.searchResults。HTTP 200 后未核验该网关业务码，结构不匹配会得到空数组。
- Multi Runtime：PlatformWebSearch 重复声明同样三项；Router 的 normalizeWebSearch 严格拒绝额外配置；Host probe 复用内核；凭据脱敏只覆盖现有 searchApiKey；管理页同样只有服务、端点和 API Key。
- Desktop / Local Runtime：输入、持久化投影、Secret Store、Runtime 初始化及设置页均只承接现有字段。只扩展内核字段会在这些路径被丢弃。
- 部署环境映射只读取 WEB_SEARCH_PROVIDER/ENDPOINT/API_KEY。增加 BOCHA_SECRET_KEY 环境变量本身不会被当前 AgentLoop 消费。
- 当前 data-agent/src 未发现直接创建 websearch 或消费这些配置字段；其内核依赖及宿主消费仍需在实际改造后做类型检查与应用验证，不能据此宣称兼容。

## 建议的目标结构

值得扩展。让配置表达服务请求，Runtime 完成确定性组装与签名；模型仍只提供 query/numResults，不承担凭据、签名或字段翻译。

使用同一个类型化搜索连接契约作为正式定义，Desktop、Router、Host 与环境映射共同消费/派生，避免再维护互相独立的字段集合。目标按以下职责组织：

1. **请求协议**：method、endpoint、固定 headers、query 参数、JSON body 模板及超时。模板只支持明确的 query/numResults 绑定和静态值；不执行任意脚本。避免通用端点同时发送 count、numResults、num_results、max_results 四组猜测字段。
2. **认证策略**：none、bearer、header、query、bws-hmac-sha256 等判别联合。BWS 的 AK/SK 属于加密凭据，时间、nonce、摘要和签名由 Runtime 每次生成。仅有自定义 Header 无法解决动态签名。
3. **响应契约**：结果数组与 title/url/snippet 的 JSON Pointer，以及可选业务成功条件和错误字段。内置 preset 提供常用默认值，自定义映射仍使用同一个契约和执行路径。
4. **边界处理**：当前业务错误必须直接失败；合法空数组才表示无结果；未知形状必须明确诊断。保留读取字节上限、输出数量上限和现有来源回执。签名请求禁止把 Authorization 随重定向转发到其他目标。

以下是建议配置形状，尚未实现，不能直接保存到当前系统：

```json
{
  "preset": "bocha-bws",
  "request": {
    "method": "POST",
    "endpoint": "https://bws.baocloud.cn/uss/apisearch",
    "headers": {"Content-Type":"application/json"},
    "bodyTemplate": {"query":{"binding":"query"}},
    "timeoutMs": 30000
  },
  "auth": {"kind":"bws-hmac-sha256","credentialRef":"<encrypted credential reference>"},
  "response": {
    "success": {"pointer":"/code","equals":"200"},
    "itemsPointer": "/result/searchResults",
    "fields": {"title":"/title","url":"/url","snippet":"/snippet"},
    "errorMessagePointer": "/message"
  }
}
```

预设先采用已经验证的最小 query，不伪装支持 count/summary；返回数量由 Runtime 按 numResults 裁剪。需要 freshness 时显式配置经确认的枚举。认证生成的头部与固定头部冲突应拒绝，凭据只能在认证或受控秘密字段中提供，不能进入普通参数文本。

## 实施与验收边界

本轮交付是调用验证、探测脚本和设计建议，未实施搜索配置扩展。若实施，应一次迁移当前搜索连接契约和所有消费方；已有 Bearer/Bocha/百度/Bing 配置做显式转换，不保留双读、静默回退或第二套配置协议。search 工具名称、模型输入及输出证据语义可以保持，连接配置和密钥更新应进入现有 revision/stamp、撤权和重载机制。

需要覆盖：签名字节与路径一致性、nonce/date 每次生成、HTTP 200 业务失败、缺失结果结构、合法零行、本地结果裁剪、密钥轮换与脱敏、保存重开、Router→Host 实际搜索、Desktop→Local 实际搜索，以及 data-agent 受影响的类型/业务路径。现有公网 Bocha 和百度/Bing 路径须各自回归；新增请求配置不进入模型上下文，工具 schema 不因本次接入改变。
