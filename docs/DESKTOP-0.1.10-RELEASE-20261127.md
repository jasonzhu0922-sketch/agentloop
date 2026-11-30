# Desktop 0.1.10 生产发布

发布日期：2026-11-27。目标：macOS 14+、Apple Silicon（arm64），production 渠道，更新序号 25。

## 发布内容

- Desktop 产品版本从 0.1.9 升至 0.1.10；package-lock workspace 版本同步。
- 交付 manifest v2 内核、内置 PPTX v2 executor，以及本轮重复动作调用、收据生产者判定和 v1 导入诊断修复。
- 6 个关键内核文件与已安装序号 24、已完成真实模型验收的文件逐字节一致；未重新宣称 0.1.10 已在本机安装或执行真实模型 Run。
- multi-runtime 本机 custom-skills 的 9 份来源 manifest 已迁移；这些目录中的本机业务包不会自动作为公共 Desktop 内置资产分发。当前账号 7 种用户包的迁移见前次验收记录。其他设备的 v1 用户包仍须重新打包、导入，升级不会兼容执行 v1。

## 生产地址与标识

- 更新源：<https://47.101.178.145:3001/desktop-updates/v2/production-arm64.json>
- 完整安装包：<https://47.101.178.145:3001/downloads/desktop/production-arm64/desktop-25.pkg>
- 安装包字节数：190709702。
- 安装包 SHA-256：`720f284b0feafa82a750f5a57f663fa9ef9bed3384bcffc3c02312896efa02d5`。
- 签名 feed SHA-256：`08a89f9e7ee8a57b6238e04e8f1bf1708a49bdb124502abefbdb2dff4109c78d`。
- Ed25519 信任公钥沿用；私钥未上传生产服务器。
- 原生宿主内容指纹与序号 24 一致，复用已验证的原生基线；符合该宿主和 Bootstrap 3 的客户端可增量更新，不符合者走完整 PKG。
- feed 有效期至 2027-02-27T00:00:00Z。

## 构建与验证

- 源 HEAD：`5770619fb4d688e5a6ed1c2ca37d4e5399ed3cde`；本轮修复和版本变更为未提交工作区内容，包内 `sourceDirty=true`。未提交或推送 Git。
- 构建时 tracked diff 快照 SHA-256：`d2b9bd74eeade1d26656a546d798fa2f55a3ce92f5f04fbdb881947374893c69`。完整快照、状态和构建日志保留在证据目录。
- Desktop 回归：222/222 通过。初次沙箱内监听回环端口失败，解除该环境限制后的正式测试通过，失败日志保留。
- PKG 构建与 App codesign deep/strict 校验通过；当前为 ad-hoc App 签名，PKG 没有 Apple Developer ID 签名/公证，不把更新 feed 签名等同于平台签名。
- 独立目录烟测通过：包内 Node 26、Python 3.12.8、Office/PDF 生成与转换、静态界面、未授权 API、生产账号服务拒绝无效凭据、服务正常关闭与重启。未访问用户业务数据库。
- 内置 PPTX manifest 使用包内同版本解析器成功解析，schema 为 `agentloop.skillExecutors/v2`。
- 对比生产序号 23 的 SQLite 变化为新增带 `[]` 默认值的 `claim_dependencies_json` 列；使用真实旧包和新包数据库实现完成旧→新→旧打开、数据保留及 integrity_check=ok。此兼容声明不表示 v1 Skill 协议仍能执行。
- 前次内核/Runtime 及真实模型验收见 [manifest v2 验收记录](DESKTOP-MANIFEST-V2-ACCEPTANCE-20261127.md)。已知全内核套件仍有 1 个既有 failure-report 错误码断言失败、2 个跳过，不宣称全仓库全绿。

## 发布过程与证据

发布前外网签名源为 0.1.9、序号 23；本机已安装序号 24，因此采用序号 25。生产工具与本地发布脚本 SHA-256 一致，服务端使用现有 Docker 镜像、禁网运行发布校验器。仅上传公共安装包、签名 feed、公钥和缺失的 329 个内容对象（5627782 字节）；服务器完整校验所有引用对象及安装包后原子替换 feed。未更换云端业务服务镜像或上传用户数据。

旧 feed 在本地证据目录和服务器私有暂存目录均有备份，序号 23 安装包与历史对象保留。客户端已见过序号 25 后不可通过恢复较低序号 feed 回滚；如需恢复代码，应重新构建并发布更高序号。

证据目录：`outputs/desktop-0.1.10-release-20261127/`。安装包目录：`apps/agentloop-desktop/release/production-0.1.10-seq25-20261127/`。

2026-11-27 22:27（Asia/Shanghai）完成生产外网核验：公开 feed 与本地签发文件逐字节一致且 Ed25519 验签通过；完整回下载 190709702 字节 PKG，SHA-256 与签名清单一致；Range 返回 206，前 1024 字节与整包一致；全部 329 个新增对象均通过公开 HTTPS 的长度与 SHA-256 校验。详见证据目录 `public-verification.json`。
