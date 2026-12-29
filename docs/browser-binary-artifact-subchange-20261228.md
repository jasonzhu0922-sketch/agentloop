# 通用二进制写入最小子变更

现有 ComputerExecutor.writeFile 只按 UTF-8 写入；convert_artifact 是源文件格式转换，不是宿主字节导入接口。浏览器 PNG、相机图像、第三方工具返回的二进制报告都需要同一受控入口。

新增 ComputerExecutor.writeBinaryFile(path, Uint8Array)：仅创建、最大 32 MiB，复用 resolveWritable 的工作区/只读根/符号链接检查、现有 Run fileRevisionScope 与 issueFileRevision。返回 path、bytes、sha256、revisionId；不增加模型工具或第二产物目录。宿主仍须从可信 grant 绑定 executor，插件只调用注入的写入能力。已有文本写入与转换行为不变。

生产者：宿主的受控二进制能力；消费者：现有 workspace_write Action/Result、文件版本、产物登记与交付。范围不包括原生图像消息；当前保存截图不表示模型已经看见图像。

验证：真实字节/hash/Run revision、路径穿越、绝对路径、符号链接、现存文件、容量限制；相关内核与 Local/Desktop/Multi Runtime 类型检查。data-agent 若本机无可复现消费入口，须记为未验证。
