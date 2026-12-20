---
name: company-accounts-export
description: 按指定月份将全部或指定共享中心的报支账套清单导出为 Excel（XLSX），保留代码、名称、本位币和共享中心。
---
# 账套清单导出

仅适用于导出指定月份全部或地区账套。沿用用户已确认月份，缺少期间时请用户指定月份，不能猜测。单纯按名称找代码用主数据搜索。

1. 调用 prepare-inputs，request 包含 period，限定共享中心时加 region。已有相关清单正式 Result 时先物化并传 input-file。
2. Runtime 自动获取清单并物化。若仍有 calls_required，只按回执补齐缺失的列表页，把前序物化回执和新页一起物化成新索引，再传入 prepare-inputs。过期或混版停止，不能用行数代替明细。
3. ready 时调用 generate，保持相同 request，传入完整 input-file 和工作区新 .xlsx 路径，以 report 输出绑定用户要求的表格目标。零条记录时只导出表头并说明无匹配记录。
