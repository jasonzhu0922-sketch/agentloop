# AgentLoop 默认 Planner

宿主创建 createDefaultPlanner() 并传入 decisions.planner。该包仅提供方法选择和工作图的静态指令。候选范围、授权、编译、修正和提交由 Runtime 负责。先构建对应版本的内核公共入口，再构建本包。

方法视图按当前目标提供目标身份、交付动作、有效约束和结构化要求。Planner 只选择未确定的方法。工作图通过目标 ID 分配责任，局部目的不能修改交付清单。宿主应同时更新内核和默认策略包。
