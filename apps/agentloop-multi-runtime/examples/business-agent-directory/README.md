# 业务 Agent 目录注册

本配置仅含公开 Agent 元数据，不包含 Report/HR 私有实现、凭据、员工数据、Release 或 Runtime。导入后后台目录显示 HR Agent 和 Report Agent，状态为“未发布”、实例为 0。不会自动激活、授权用户或允许业务执行，general-agent 的兼容入口不受影响。

在应用目录中，由有权访问 Router 部署环境的操作员执行：

```sh
node --env-file-if-exists=.env scripts/register-platform.ts examples/business-agent-directory/platform.json
```

命令写入当前 Router 配置指定的 SQL，不要求重启服务。重复导入相同 Manifest 安全；冲突的不可变 Manifest 拒绝覆盖。先核实目标数据库；不要把生产凭据写进配置或提交仓库。

正式发布需另提供经过核验的私有模块/依赖引用、固定模型目录版本的 Release，以及独立 Host/容器的存储、服务身份、连接器、可信身份与环境限制。待实例心跳和实际消费验证通过后，再从管理端激活，并向指定用户配置 Agent/Skill 授权。目录注册不能代替以上步骤。
