"""历史 LLM 填充实现。

生产流水线已改为 `render.py` 确定性渲染；本模块仅保留给自然语言查询解析和兼容调用。
"""
import json
import re
from pathlib import Path

from . import config
from .template import load_template
from .validate import validate_report


def build_prompt(template_text, aggregated_json, company_name, period_label):
    """组装发给 LLM 的 prompt。"""
    data_str = json.dumps(aggregated_json, ensure_ascii=False, indent=2)

    system_msg = (
        "你是一个财务报告撰写助手。根据提供的 JSON 数据填充模板, 生成正式的预付账款超期提示函。\n"
        "严格遵守专用规则，只输出最终报告。\n"
    )

    user_msg = (
        f"被提示公司全称：{company_name}\n"
        f"统计截止期间：{period_label}\n"
        f"期间口径：period_start = period_end, 单月报告\n\n"
        f"模板：\n{template_text}\n\n"
        f"数据(JSON)：\n{data_str}\n\n"
        "请用上述数据填充模板, 输出完整的提示函正文。"
        "供应商段落按 JSON 中 suppliers 数组的顺序编号(1、2、3……), 全部列出, 不省略。"
        "只输出最终报告, 不要解释。"
    )
    return system_msg, user_msg


def fill(template_path, data_path, company_name, period_label, llm_config=None):
    """调用 LLM 填充模板, 返回报告 Markdown 文本。"""
    cfg = llm_config or config.get_llm_config()

    template_text = load_template(template_path)
    aggregated_json = json.loads(Path(data_path).read_text(encoding="utf-8"))

    # 数据中已含公司名(COMPANY_CODE_CN), 优先用显式参数, 否则取数据
    if not company_name:
        company_name = aggregated_json.get("company_name", "")
        print(f"[填充] 从数据中取公司名: {company_name}")

    system_msg, user_msg = build_prompt(
        template_text, aggregated_json, company_name, period_label
    )

    from openai import OpenAI  # 惰性导入：不使用 LLM 时无需安装 openai

    client = OpenAI(api_key=cfg["api_key"], base_url=cfg.get("base_url"))

    print(f"[填充] 调用 LLM (model={cfg.get('model')}) ...")
    response = client.chat.completions.create(
        model=cfg.get("model"),
        messages=[
            {"role": "system", "content": system_msg},
            {"role": "user", "content": user_msg},
        ],
        temperature=0.3,
    )
    report = response.choices[0].message.content
    # 转 DOCX 前校验：标题补 #、检查残留占位符
    report, issues = validate_report(report)
    for iss in issues:
        print(f"[校验] {iss}")

    # has_ar 为 false(所有供应商均无应收往来)时, 去掉"并提请关注与应收关联事项"
    if not aggregated_json.get("has_ar", True):
        report = re.sub(r"[, ,]\s*并提请关注与应收关联事项", "", report)

    print("[填充] 完成")
    return report


def parse_query(query, llm_config=None):
    """从自然语言解析公司代码/名称/期间/地区, 返回 dict。"""
    cfg = llm_config or config.get_llm_config()
    from openai import OpenAI  # 惰性导入：不使用 LLM 时无需安装 openai

    client = OpenAI(api_key=cfg["api_key"], base_url=cfg.get("base_url"))

    system_msg = (
        "你是一个参数提取助手。从用户的自然语言中提取以下字段, 以 JSON 输出：\n"
        '- "company_code": 公司代码(纯数字, 如 "8194")\n'
        '- "company_name": 用户明确提供的公司全称；如只有简称, 原样填简称, 不得自行扩展\n'
        '- "region": 地区/共享中心分支(如“上海地区”→"上海"、“武汉大区情况”→"武汉"、"华东地区"→"华东"；未提及填空字符串 "")\n'
        '- "period": 会计期间, 格式 YYYYMM(如 "202606")\n\n'
        "规则：\n"
        '- 日期统一转为 YYYYMM 格式, 如「2026年6月」→ "202606"\n'
        '- 如果用户未提及公司名称/简称, company_name 填空字符串 ""\n'
        '- 如果用户未提及公司代码, company_code 填空字符串 ""\n'
        '- company_code 只能填写用户明确提供的数字型公司/账套代码；公司简称到代码的映射已由调用方使用 name_abbr.xlsx 预处理, 本兜底解析不得自行推测\n'
        '- 如果用户未提及地区, region 填空字符串 ""\n'
        '- 地区提问(如“xx地区情况”)与具体公司提问要区分开：提到“地区/大区/区域”时填 region, company_code/company_name 留空；只提到具体公司时不填 region\n'
        "- 只输出 JSON, 不要解释"
    )

    print(f"[解析] 查询: {query}")
    response = client.chat.completions.create(
        model=cfg.get("model"),
        messages=[
            {"role": "system", "content": system_msg},
            {"role": "user", "content": query},
        ],
        temperature=0,
    )
    raw = response.choices[0].message.content.strip()
    # 兼容模型偶尔用 ```json 包裹的情况
    if raw.startswith("```"):
        raw = raw.split("\n", 1)[1].rsplit("```", 1)[0].strip()
    result = json.loads(raw)
    print(f"[解析] 结果: {result}")
    return result
