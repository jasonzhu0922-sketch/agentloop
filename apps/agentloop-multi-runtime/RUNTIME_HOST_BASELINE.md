# Runtime Host 基线契约

Runtime Host 只能在声明的工具、Python 模块、Node 模块均已可用后注册并接收 Run。它不得在 Run 执行或 recovery 中执行 `pip install`、`npm install` 或修补镜像。

云端、Local Runtime 与 Desktop 使用同一 [bindAgentExecutor](../../packages/agentloop-agent/src/executor.ts)。托管沙箱的最低要求是 Node ≥ 26、Python 3 和可在内存中建库查询的 SQLite。Node 默认绑定当前运行时，Python 依次采用受信实例指定的解释器、python3 别名、RUNTIME_PYTHON 和 PATH 中的 python3。指定项失效就拒绝，保留虚拟环境入口并固定真实目标。Desktop 发行包仍要求独立 Python 3.12 和 Node 26。

[Python 依赖](../../packages/agentloop-agent/runtime-tools/requirements.txt)和[工具清单](../../packages/agentloop-agent/runtime-tools/local-runtime-tools.mjs)供 Desktop 打包、本地 Host 和两种 Docker 构建共用。应用目录内的 requirements.txt 仅引用这份清单。完整版默认含 PostgreSQL 和 MySQL 驱动。精简嵌入式宿主与专用环境可按需声明依赖。声明只描述启动时必须验证的安装条件。没有声明某个扩展时，宿主不为它提供可用性保证，也不会因此卸载包或阻断网络。

| 能力 | 基线内容 |
| --- | --- |
| PDF | `pypdf`、`pdfplumber`、`reportlab`、`qpdf`、Poppler、Ghostscript |
| Office Open XML | `markitdown[pptx]`、`openpyxl`、`pandas`、`Pillow`、`lxml`、`defusedxml`、`pandoc` |
| 数据/数据库 | `numpy`、`sqlite3`、`PyMySQL`、`psycopg[binary,pool]`、`sqlglot` |
| 图像/OCR/GIF | `imageio`、`imageio-ffmpeg`、`Pillow`、`pytesseract`、`pdf2image`、Tesseract、FFmpeg |
| MCP/模型适配 | `mcp`、`anthropic` |

## Docker 预装

`Dockerfile` 和 `Dockerfile.runtime-host-overlay` 都执行以下等价流程：

```sh
apt-get install -y ffmpeg fonts-noto-cjk ghostscript pandoc poppler-utils \
  python3 python3-venv qpdf tesseract-ocr unzip zip
python3 -m venv /opt/agentloop-runtime-tools
/opt/agentloop-runtime-tools/bin/pip install -r requirements.txt
```

默认使用镜像基础层的 Debian 源。若该源在部署网络中不可达，可在构建时显式提供合规镜像，而不是让构建无限等待：

```sh
docker build --build-arg APT_MIRROR=https://mirrors.aliyun.com/debian \
  --file apps/agentloop-multi-runtime/Dockerfile.runtime-host-overlay \
  --tag agentloop-multi-runtime:runtime-baseline-local .
```

Node 基线由 `apps/agentloop-multi-runtime/package.json` 和根 `package-lock.json` 锁定。构建时先 `npm ci --ignore-scripts`，随后只为需要原生二进制的 `sharp` 执行：

```sh
npm rebuild sharp --workspace agentloop-multi-runtime --foreground-scripts
```

预装并在 Host 启动时实际加载的 Node 模块为 `docx`、`pptxgenjs`、`react`、`react-dom`、`react-icons`、`sharp`。这里是模块加载，不是 `require.resolve`，所以 `sharp` 缺失原生二进制会阻止 Host 就绪。

## 本地 Host

`npm run start:local --workspace agentloop-multi-runtime` 创建或更新 `data/local/runtime-tools` 虚拟环境，按同一 `requirements.txt` 安装。系统命令仍由宿主机包管理器提供；启动时将逐个验证，缺任一项即拒绝注册 Host。

## LibreOffice 不是基线

基础 Host 不安装 `soffice`。PDF 合并/拆分/提取、OCR、DOCX/PPTX/XLSX 的结构读写不依赖它。只有下列任务需要单独调度到 Office-capable Host：旧 `.doc`/`.ppt` 转换、原生 Office 公式重算、DOCX/PPTX 的 Office 渲染转 PDF 后视觉验收。该 Host 额外安装 LibreOffice 并显式声明 `RUNTIME_REQUIRED_COMMANDS` 含 `soffice`；不能把它伪装成基础能力。

## 扩展与准入

- 宿主通过 `executorRequirements` 的 `commands`、`pythonModules` 和 `nodeModules` 选择扩展。云端对应 `RUNTIME_REQUIRED_COMMANDS`、`RUNTIME_REQUIRED_PYTHON_MODULES` 和 `RUNTIME_REQUIRED_NODE_MODULES`，逗号分隔，显式值替换宿主默认清单。受信模块在自身 `requirements` 中声明额外依赖，按实例合并去重。模块必需项和最低要求无法被空清单关闭。Design 自行声明 sharp。Report 的专用解释器须同时满足所选宿主与模块依赖。
- 例如嵌入式宿主设置 `executorRequirements: { pythonModules: ["psycopg", "psycopg_pool", "pymysql"] }`，启动时实际导入这些包。数据库地址、凭据和读写授权由受信连接服务另行决定。禁止把凭据放进命令环境或模型参数。未核验的驱动不列入实例目录。SQLite 验证包含实际查询，其他驱动的导入证据不保证可连接业务库。
- 受管 Release 的 Skill 依赖按绑定解释器在同一执行器检查，包内要求只读，不执行安装脚本。命令必须在受信可执行入口中存在，环境依赖检查执行器实际环境。原生宿主自定义 transport 仍拥有远程安装和检查契约，拒绝后禁止回落本机。
- 镜像预装后，每个实例接单前在实际后端验证。缺依赖时拒绝该实例，多实例 Host 保留其他可用实例。管理端按完整部署身份读取版本和已核验驱动。多实例健康接口不拿首项代表其他实例。
