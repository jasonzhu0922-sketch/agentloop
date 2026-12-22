# AgentLoop 默认 Resolver

宿主从本包导入 createDefaultResolver，将返回值传给 RunService 的 decisions.resolver。先构建匹配的内核公共接口，再构建本包。策略同步准备语义指令，Runtime 负责请求、权限、候选解析、绑定和提交。

本版本使用 `resolver/v2`。文件的创建、修改、转换只在交付成员上选择一次。生成新文件可以省略动作。修改或转换现有文件应选择原件并保留成员动作。方法选择和文件交付分别绑定。未提交的旧草案不能作为新协议的决定继续使用，历史正式记录沿用原读取契约。
