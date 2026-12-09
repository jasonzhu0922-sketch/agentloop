# 运行排障

仅入口命令失败时读取。

- 使用 managed Python 3.11+。
- 取数只用 `scripts/fetch_connector_inputs.py`。
- 写入 `RUNTIME_OUTPUT_PATH`；本地回退 `products/`。
- 只以 `OUTPUT_FILE:<path>` 作为发布依据。
