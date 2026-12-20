"""Deterministic demo fixtures for explicit offline report verification."""
ACCOUNTS = [{"COMPANY_CODE": c, "COMPANY_CODE_CN": n, "COMPANY_ACCOUNT": "CNY", "SHARE_CENTER_BRANCH_CN": r} for c,n,r in [("DEMO001", "模拟华东公司", "模拟华东"), ("DEMO002", "模拟华南公司", "模拟华南")]]

ENTERPRISE = "模拟企业有限公司"


def _enterprise_call(operation, arguments):
    name = str(arguments.get("busiName") or "").strip()
    if operation == "search":
        candidates = [{"name": ENTERPRISE, "credit_no": "91310000MOCK00001", "status": "存续", "oper_name": "模拟法人"}]
        query = name.lower()
        return [row for row in candidates if not query or query in row["name"].lower()]
    if name and name != ENTERPRISE:
        return []
    detail = {
        "name": ENTERPRISE, "credit_no": "91310000MOCK00001", "status": "存续",
        "regist_capi": "1000 万人民币", "oper_name": "模拟法人", "scope": "企业信息技术服务。",
        "address": "上海市模拟区", "phone": "021-00000000", "econ_kind": "有限责任公司",
        "partners": [{"name": "模拟股东", "stock_percent": "100%", "should_capi": "1000 万"}],
        "branches": [], "employees": [{"name": "模拟法人", "position": "法定代表人"}],
        "websites": [],
    }
    if operation == "detail":
        return detail
    if operation == "creditScore":
        return {"creditScore": [{"name": ENTERPRISE, "score": 820, "score_level": "A", "row_update_time": 1761955200000}]}
    if operation == "entCreditRating":
        return {"entCreditRating": {"data": [{"name": ENTERPRISE, "creditname": "模拟评级机构", "rating": "AA", "ratingdate": "2026-10-31", "noticedate": "2026-10-31", "ratetype": "1", "ratefwd": "1"}]}}
    if operation == "stockReport":
        return {"enterprise": {"name": ENTERPRISE, "econ_kind": "有限责任公司", "status": "存续"}, "actual_invest_path": ENTERPRISE, "stock_holder_one": [{"name": "模拟股东", "invest_path": ENTERPRISE, "stock_holder": [{"name": "模拟股东", "percent": "100%", "amount": "1000", "unit": "万"}]}]}
    if operation == "investments":
        return {"count": 1, "data": [{"invest_name": "模拟子公司", "invest_status": "存续", "invest_oper_name": "模拟法人", "invest_regist_capi": "100 万", "invest_start_date": "2020-01-01"}] if int(arguments.get("offset", 0) or 0) == 0 else []}
    if operation == "reportListByName":
        return {"total": 1, "items": [{"report_year": "2025", "report_date": "2026-06-30", "base": {"name": ENTERPRISE}}]}
    if operation == "zCFZBList":
        return {"total": 1, "items": [{"reportdate": "2026-09-30", "format_reportdate": "2026-09-30", "asset": {"total_assets": "1000"}, "liability": {"total_liabilities": "300"}, "equity": {"total_equity": "700"}}]}
    if operation == "zYCWZBList":
        return {"total": 1, "items": [{"reportdate": "2026-09-30", "format_reportdate": "2026-09-30", "profit": {"roe": "12.34"}}]}
    raise ValueError("unknown enterprise operation")

def mock_call(source, operation, arguments):
 if source == "enterprise-info": return _enterprise_call(operation, arguments)
 if source == "time_service" and operation == "get_current_datetime":
  from datetime import datetime
  from zoneinfo import ZoneInfo
  return datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
 p=arguments.get("params", arguments)
 codes=p.get("codes", p.get("companyCode", []))
 if isinstance(codes,str): codes=[codes] if codes else []
 accounts=[a for a in ACCOUNTS if not codes or a["COMPANY_CODE"] in codes]
 regions=p.get("shareCenterBranchCn", [])
 if isinstance(regions,str): regions=[regions] if regions else []
 if regions: accounts=[a for a in accounts if a["SHARE_CENTER_BRANCH_CN"] in regions]
 if operation in ("baowu_get_company_accounts", "JR_RPT03"): return accounts
 if operation.startswith("S_BZ"):
  bills=p.get("billNos", p.get("billNo", []))
  if isinstance(bills,str): bills=bills.split(",")
  return [{"billNo":b,"value":1} for b in bills if operation.endswith("995") or b.endswith("-2")]
 if not accounts: return []
 result=[]
 for a in accounts:
  c=a["COMPANY_CODE"]; name=a["COMPANY_CODE_CN"]
  period=p.get("updateTime",p.get("yMonEnd","202610"))
  for i in (1,2):
   bill=f"{c}-{period}-{i}"
   if operation=="YFZK_RPT01":
    result.append({**a,"VENDOR_NAME":f"模拟供应商{i}","VENDOR_CODE":f"MOCK{i}","ORI_ACCT_AMT":100000*i,"RMB_AMT":50000*i,"ACCT_AMT":50000*i,"YU_RADIO":0.5,"FASH_DATE":f"{int(period[:4])-1}0101","EXPIRE_DATE":f"{int(period[:4])-1}1231","HAS_AR":"N","ORDER_NO":bill,"CURRENCY_CODE":"CNY","CURRENCY_NAME":"人民币"})
   elif operation=="JR_RPT01":
    result.append({**a,"COMPANY_INNER_CODE_CNSHORT":name,"SECOND_INNER_CODE_GL":c,"VENDOR_CODE":f"MOCK{i}","VENDOR_NAME":f"模拟禁入供应商{i}","BILL_NO":bill,"INTERCEPT_TIME":f"{period[:4]}-{period[4:]}-05 09:00:00","INTERCEPT_AMT":100000*i,"PAY_AMT":80000*i,"PAYED_RMB_AMT":50000*i,"BILL_ALL_AMT":100000*i,"BILL_STATUS":"21" if i==1 else "40","BILL_STATUS_CN":"驳回" if i==1 else "复核通过","APPR_OPINION":"模拟数据"})
   elif operation=="JR_RPT02":
    result.append({"BILL_NO":bill,"VENDOR_CODE":f"MOCK{i}","INVOICE_NO":f"SIMINV{i}","ACTION_TYPE_DESC":"驳回" if i==1 else "复核通过","CREATE_TIME":f"{period[:4]}-{period[4:]}-06 10:00:00","MIS_DESC":"模拟审核"})
 return result
