"""Execute original report pipelines with bounded host configuration and receipts."""
import shutil
import argparse, contextlib, hashlib, json, os, re, sys, uuid, zipfile
from pathlib import Path
from .mcp_client import ReportDataClient, EmptyData

def validate_request(r, skill):
 allowed={"companies","periodStart","periodEnd","kind"}
 if skill=="banned-supplier-report": allowed.add("mainOnlyQuote")
 if not isinstance(r,dict) or set(r)-allowed: raise ValueError("请求字段无效")
 companies=r.get("companies")
 if not isinstance(companies,list) or not 1<=len(companies)<=20 or any(not isinstance(c,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,40}",c) for c in companies) or len(set(companies))!=len(companies): raise ValueError("companies 必须是 1 至 20 个不同的账套代码")
 for key in ("periodStart","periodEnd"):
  if not isinstance(r.get(key),str) or not re.fullmatch(r"20[0-9]{2}(0[1-9]|1[0-2])",r[key]): raise ValueError("期间必须为 YYYYMM")
 if r["periodStart"]>r["periodEnd"]: raise ValueError("开始期间不能晚于结束期间")
 if skill=="prepay-overdue-report" and r["periodStart"]!=r["periodEnd"]: raise ValueError("预付报告每次只支持单月")
 if r.get("kind","report") not in ("report","insights"): raise ValueError("kind 必须为 report 或 insights")
 if "mainOnlyQuote" in r and (r.get("kind","report")!="report" or len(companies)!=1 or not isinstance(r["mainOnlyQuote"],str) or not 0<len(r["mainOnlyQuote"].strip())<=256): raise ValueError("主件限定必须引用单份报告的用户要求")
 return r

def stamp_docx(path):
 from docx import Document
 d=Document(path)
 for section in d.sections:
  section.header.paragraphs[0].text="模拟数据 · 仅用于功能演示 · 非正式业务报告"
 d.save(path)

def write_empty_json(path, request, data_mode):
 import json as json_module
 path.write_text(json_module.dumps({
  "schema":"report-agent.emptyResult/v1",
  "status":"empty",
  "dataMode":data_mode,
  "kind":request.get("kind","insights"),
  "request":request,
  "message":"接口已成功完成核对，返回 0 条记录；本文件仅为无数据说明，不是正式业务报告。",
 },ensure_ascii=False,indent=2)+"\n")

def empty_company(skill, company):
 prepay=skill=="prepay-overdue-report"
 return {"company":company,"status":"empty",
         "message":"该账套无超期记录" if prepay else "该期间两项供应商结算查询均返回 0 条记录",
         "record_counts":{"data":0} if prepay else {"data1":0,"data2":0}}

def delivery_receipt(skill,request,client,results,status):
 receipt={"schema":"report-agent.delivery/v1","status":status,"transport":client.mode,"dataMode":client.data_mode or "unknown","kind":request.get("kind","report"),"skill":skill,"request":request,"results":results,"mcpCalls":client.calls,"artifacts":[]}
 receipt["evidenceReceipt"]={
  "schema":"agentloop.toolEvidenceReceipt/v1",
  "evidenceKinds":{
   "satisfied":["source_summary","record_counts"] if status in ("success","empty") else [],
   "caveated":["explicit_caveats"] if status=="empty" else [],
   "failed":[] if status in ("success","empty") else ["source_summary"],
  },
  "caveats":["本次查询范围内返回 0 条记录，未生成正式业务报告。"] if status=="empty" else [],
 }
 return receipt

def execute(skill_root, request, output, client=None):
 skill_root=Path(skill_root).resolve(); skill=json.loads((skill_root/"agentloop.skill.json").read_text())["identity"]["name"]
 request=validate_request(request,skill)
 workspace=Path(os.environ["AGENTLOOP_WORKSPACE_ROOT"]).resolve()
 output=Path(output)
 if not output.is_absolute(): output=workspace/output
 output=output.resolve()
 if not output.is_relative_to(workspace) or output==workspace or output.suffix not in (".zip", ".docx", ".json") or any(p.startswith(".") for p in output.relative_to(workspace).parts): raise ValueError("output 必须是工作区内的 DOCX/JSON/ZIP 路径")
 if output.suffix==".docx" and (len(request["companies"])!=1 or request.get("kind","report")!="report"): raise ValueError("DOCX 每次生成一个账套；多个账套分别调用")
 if output.suffix==".json" and request.get("kind")!="insights": raise ValueError("JSON 输出只用于 insights")
 if output.exists(): raise ValueError("输出文件已存在，请使用新路径")
 operation=workspace/"report-work"/uuid.uuid4().hex
 operation.mkdir(parents=True)
 os.environ["RUNTIME_OUTPUT_PATH"]=str(operation)
 os.environ["UPLOAD_INPUT_PATH"]=str(operation)
 sys.path.insert(0,str(skill_root))
 from scripts.fetch_mcp_inputs import fetch_single
 if skill=="banned-supplier-report":
  from scripts.fetch_mcp_inputs import NoSettlementRecords
 client=client or ReportDataClient()
 results=[]; deliveries=[]
 for company in request["companies"]:
  folder=operation/company; folder.mkdir()
  try:
   if skill=="prepay-overdue-report":
    from scripts.prepay_letter.json_inputs import normalize_json_to_csv
    from scripts.prepay_letter.pipeline import generate_one
    data=fetch_single(company,request["periodEnd"],output_dir=folder/"source",call_mcp=client,account_reader=client)
    if not data["data_rows"]: raise EmptyData("该账套无超期记录")
    account=json.loads(Path(data["account"]).read_text())[0]
    csv=normalize_json_to_csv([data["data"]],folder/"data.csv","data")
    result=generate_one(company,account.get("COMPANY_CODE_CN",company),request["periodEnd"],workdir=folder/"generated",skip_fetch=True,retries=0,data_csv=csv,company_account=account.get("COMPANY_ACCOUNT",""),docx_name="预付账款超期提示.docx")
   else:
    from scripts.banned_supplier_settlement.json_inputs import normalize_json_to_csv
    from scripts.banned_supplier_settlement.pipeline import generate_report
    try:
     data=fetch_single(company,request["periodStart"],request["periodEnd"],output_dir=folder/"source",call_mcp=client,retry_attempts=1)
    except NoSettlementRecords as exc:
     raise EmptyData(str(exc)) from exc
    paths={k:normalize_json_to_csv(data[k] if isinstance(data[k],list) else [data[k]],folder/(k+".csv"),k) for k in ("data1","data2","data4","data5")}
    result=generate_report(paths["data1"],paths["data2"],request["periodStart"],request["periodEnd"],folder/"generated",skill_root/"assets/templates/banned_supplier_settlement.md",force=True,skip_fetch=True,package_delivery=False,company_code=company,data4_path=paths["data4"],data5_path=paths["data5"],insights_only=request.get("kind")=="insights")
   if result["status"]!="success": raise RuntimeError(result.get("error","报告生成失败"))
   outputs=result["outputs"]
   if request.get("kind")=="insights":
    keys=("json",) if skill=="prepay-overdue-report" else ("insights",)
   else:
    keys=("docx",) if skill=="prepay-overdue-report" or request.get("mainOnlyQuote") else ("docx","attachment1","attachment2")
   for key in keys:
    if key not in outputs: raise RuntimeError("报告缺少必需成员 "+key)
    path=Path(outputs[key])
    if not path.is_file() or not path.resolve().is_relative_to(operation): raise RuntimeError("报告文件未落盘")
    if client.data_mode=="mock" and path.suffix==".docx": stamp_docx(path)
    deliveries.append((path,company+"/"+path.name))
   result.pop("duration_s",None)
   results.append({"company":company,"status":"success","warnings":result.get("warnings",[]),"record_counts":data.get("row_counts",{"data":data.get("data_rows")})})
  except EmptyData:
   results.append(empty_company(skill,company))
  except Exception as exc:
   item={"company":company,"status":"failed","error":str(exc)}
   if hasattr(exc,"to_dict"):
    item["error_detail"]=exc.to_dict()
   results.append(item)
 count=sum(r["status"]=="success" for r in results)
 status="success" if count==len(results) else ("partial" if count else ("empty" if all(r["status"]=="empty" for r in results) else "failed"))
 receipt=delivery_receipt(skill,request,client,results,status)
 # Empty reports have no deliverable files. Insights retain their JSON export.
 artifact_paths=[]
 if status=="empty" and output.suffix==".json":
  output.parent.mkdir(parents=True,exist_ok=True)
  write_empty_json(output,request,client.data_mode or "unknown")
  artifact_paths.append(output)
 if status=="success":
  output.parent.mkdir(parents=True,exist_ok=True)
  if output.suffix==".zip":
   with zipfile.ZipFile(output,"x",zipfile.ZIP_DEFLATED) as z:
    z.writestr("README.txt",("模拟数据，仅用于功能演示。\n" if client.data_mode=="mock" else "真实接口数据。\n")+"本包内容类型："+receipt["kind"]+"\n")
    z.writestr("receipt.json",json.dumps(receipt,ensure_ascii=False,indent=2))
    for path,name in deliveries: z.write(path,name)
  elif output.suffix==".json":
   output.write_text(json.dumps({"dataMode":client.data_mode or "unknown","kind":"insights","request":request,"companies":[{"company":name.split("/")[0],"insights":json.loads(path.read_text())} for path,name in deliveries]},ensure_ascii=False,indent=2))
  else:
   primary=deliveries[0][0]
   shutil.copyfile(primary,output)
   for i,(path,name) in enumerate(deliveries[1:],1):
    attachment=output.with_name(output.stem+f"-attachment{i}.docx")
    if attachment.exists(): raise ValueError("附件路径已存在")
    shutil.copyfile(path,attachment);artifact_paths.append(attachment)
  artifact_paths.insert(0,output)
 receipt["artifacts"]=[{"path":str(p),"sha256":hashlib.sha256(p.read_bytes()).hexdigest(),"bytes":p.stat().st_size,"kind":receipt["kind"]} for p in artifact_paths]
 (operation/"receipt.json").write_text(json.dumps(receipt,ensure_ascii=False,indent=2))
 return receipt

def main(skill_root):
 parser=argparse.ArgumentParser()
 parser.add_argument("action",choices=["generate","prepare-inputs"])
 parser.add_argument("--period")
 parser.add_argument("--request-json")
 parser.add_argument("--output")
 parser.add_argument("--input-file", nargs="?")
 args=parser.parse_args()
 try:
  with contextlib.redirect_stdout(sys.stderr):
   if not args.request_json: raise ValueError("需要 request-json")
   if args.action=="prepare-inputs":
    from .source_inputs import prepare_inputs
    result=prepare_inputs(skill_root,json.loads(args.request_json),args.input_file)
   else:
    if not args.output: raise ValueError("generate 需要 output")
    result=execute(skill_root,json.loads(args.request_json),args.output,client=ReportDataClient(input_file=args.input_file))
  print(json.dumps(result,ensure_ascii=False))
  # Empty business data is a completed query with a valid zero-row result. It
  # must not be surfaced to AgentLoop as a process failure (exit code 2).
  return 0 if result.get("status","success") in ("success", "empty", "calls_required", "ready", "ready_with_source_failures") else 2
 except Exception as exc:
  print(json.dumps({"status":"failed","error":str(exc),"error_detail":exc.to_dict() if hasattr(exc,"to_dict") else None},ensure_ascii=False));return 2
