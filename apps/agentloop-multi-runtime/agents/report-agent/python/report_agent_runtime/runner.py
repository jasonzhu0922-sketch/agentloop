"""Execute original report pipelines with bounded host configuration and receipts."""
import shutil
import argparse, contextlib, hashlib, json, os, re, sys, uuid, zipfile
from pathlib import Path
from .connectors import Connector, EmptyData

def validate_request(r, skill):
 if not isinstance(r,dict) or set(r)-{"companies","periodStart","periodEnd","kind"}: raise ValueError("请求字段无效")
 companies=r.get("companies")
 if not isinstance(companies,list) or not 1<=len(companies)<=20 or any(not isinstance(c,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,40}",c) for c in companies) or len(set(companies))!=len(companies): raise ValueError("companies 必须是 1 至 20 个不同的账套代码")
 for key in ("periodStart","periodEnd"):
  if not isinstance(r.get(key),str) or not re.fullmatch(r"20[0-9]{2}(0[1-9]|1[0-2])",r[key]): raise ValueError("期间必须为 YYYYMM")
 if r["periodStart"]>r["periodEnd"]: raise ValueError("开始期间不能晚于结束期间")
 if skill=="prepay-overdue-report" and r["periodStart"]!=r["periodEnd"]: raise ValueError("预付报告每次只支持单月")
 if r.get("kind","report") not in ("report","insights"): raise ValueError("kind 必须为 report 或 insights")
 return r

def stamp_docx(path):
 from docx import Document
 d=Document(path)
 for section in d.sections:
  section.header.paragraphs[0].text="模拟数据 · 仅用于功能演示 · 非正式业务报告"
 d.save(path)

def write_empty_docx(path, company, period, *, attachment=None):
 """Create a truthful empty-result notice for an artifact-bound report Run."""
 from docx import Document
 d=Document()
 d.add_heading("本期无业务记录", level=1)
 d.add_paragraph(f"账套：{company}")
 d.add_paragraph(f"期间：{period}")
 d.add_paragraph("结论：接口已成功完成核对，返回 0 条记录。本文件仅为无数据说明，不是正式业务报告。")
 if attachment:
  d.add_paragraph(f"文件类型：{attachment}")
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

def execute(skill_root, request, output, connector=None):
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
 from scripts.fetch_connector_inputs import fetch_single, document_rows
 connector=connector or Connector()
 def caller(**kwargs):
  document=connector(**kwargs)
  # A successful, complete connector response with no matching business rows
  # is an empty result. Classify it before the upstream generator turns its
  # required input into a generic exception; connector/protocol errors still
  # propagate unchanged from the call above.
  empty_source="YFZK_RPT02" if skill=="prepay-overdue-report" else "JR_RPT01"
  if kwargs["ctool_id"]==empty_source and not document_rows(document):
   raise EmptyData("该账套本期无预付账款超期记录" if skill=="prepay-overdue-report" else "该期间无禁入供应商拦截记录")
  return document
 results=[]; deliveries=[]
 for company in request["companies"]:
  folder=operation/company; folder.mkdir()
  try:
   if skill=="prepay-overdue-report":
    from scripts.prepay_letter.json_inputs import normalize_json_to_csv
    from scripts.prepay_letter.pipeline import generate_one
    data=fetch_single(company,request["periodEnd"],output_dir=folder/"source",call_connector=caller)
    if not data["data_rows"]: raise EmptyData("该账套无超期记录")
    account=json.loads(Path(data["account"]).read_text())[0]
    csv=normalize_json_to_csv([data["data"]],folder/"data.csv","data")
    result=generate_one(company,account.get("COMPANY_CODE_CN",company),request["periodEnd"],workdir=folder/"generated",skip_fetch=True,retries=0,data_csv=csv,company_account=account.get("COMPANY_ACCOUNT",""),docx_name="预付账款超期提示.docx")
   else:
    from scripts.banned_supplier_settlement.json_inputs import normalize_json_to_csv
    from scripts.banned_supplier_settlement.pipeline import generate_report
    data=fetch_single(company,request["periodStart"],request["periodEnd"],output_dir=folder/"source",call_connector=caller,retry_attempts=1)
    paths={k:normalize_json_to_csv(data[k] if isinstance(data[k],list) else [data[k]],folder/(k+".csv"),k) for k in ("data1","data2","data4","data5")}
    result=generate_report(paths["data1"],paths["data2"],request["periodStart"],request["periodEnd"],folder/"generated",skill_root/"assets/templates/banned_supplier_settlement.md",force=True,skip_fetch=True,package_delivery=False,company_code=company,data4_path=paths["data4"],data5_path=paths["data5"],insights_only=request.get("kind")=="insights")
   if result["status"]!="success": raise RuntimeError(result.get("error","报告生成失败"))
   outputs=result["outputs"]
   keys=("insights",) if request.get("kind")=="insights" and skill!="prepay-overdue-report" else (("json",) if request.get("kind")=="insights" else ("docx","attachment1","attachment2"))
   for key in keys:
    if key not in outputs: continue
    path=Path(outputs[key])
    if not path.is_file() or not path.resolve().is_relative_to(operation): raise RuntimeError("报告文件未落盘")
    if connector.data_mode=="mock" and path.suffix==".docx": stamp_docx(path)
    deliveries.append((path,company+"/"+path.name))
   result.pop("duration_s",None)
   results.append({"company":company,"status":"success","warnings":result.get("warnings",[]),"record_counts":data.get("row_counts",{"data":data.get("data_rows")})})
  except EmptyData as exc: results.append({"company":company,"status":"empty","error":str(exc)})
  except Exception as exc:
   item={"company":company,"status":"failed","error":str(exc)}
   if hasattr(exc,"to_dict"):
    item["error_detail"]=exc.to_dict()
   results.append(item)
 count=sum(r["status"]=="success" for r in results)
 status="success" if count==len(results) else ("partial" if count else ("empty" if all(r["status"]=="empty" for r in results) else "failed"))
 receipt={"schema":"report-agent.delivery/v1","status":status,"transport":connector.mode,"dataMode":connector.data_mode or "unknown","kind":request.get("kind","report"),"skill":skill,"request":request,"results":results,"connectorCalls":connector.calls,"artifacts":[]}
 # A failed/partial operation retains evidence but never becomes a completed report.
 # An empty result is different: the connector and deterministic pipeline ran to
 # completion, and the business conclusion is simply that there is nothing to
 # report.  Keep that distinction in the receipt and process exit status so the
 # Runtime does not turn a valid empty business result into a failed Run.
 artifact_paths=[]
 if status=="empty" and output.suffix in (".docx", ".json"):
  output.parent.mkdir(parents=True,exist_ok=True)
  if output.suffix==".json":
   if request.get("kind")!="insights":
    raise ValueError("空结果 JSON 只用于 insights")
   empty_outputs=[output]
  else:
   empty_outputs=[output]
  if output.suffix==".docx" and skill=="banned-supplier-report" and request.get("kind","report")=="report":
   empty_outputs.extend([
    output.with_name(output.stem+"-attachment1.docx"),
    output.with_name(output.stem+"-attachment2.docx"),
   ])
  if any(path.exists() for path in empty_outputs):
   raise ValueError("空结果说明文件路径已存在，请使用新路径")
  if output.suffix==".json":
   write_empty_json(output, request, connector.data_mode or "unknown")
  if output.suffix==".docx":
   for path in empty_outputs:
    if path == output:
     continue
    write_empty_docx(path, results[0]["company"], request["periodEnd"], attachment=path.stem)
  # The primary JSON notice is already written above; the primary DOCX is
  # written below with the same content as its attachments.
  if output.suffix==".docx":
   write_empty_docx(output, results[0]["company"], request["periodEnd"])
  artifact_paths.extend(empty_outputs)
 if status=="success":
  output.parent.mkdir(parents=True,exist_ok=True)
  if output.suffix==".zip":
   with zipfile.ZipFile(output,"x",zipfile.ZIP_DEFLATED) as z:
    z.writestr("README.txt",("模拟数据，仅用于功能演示。\n" if connector.data_mode=="mock" else "真实接口数据。\n")+"本包内容类型："+receipt["kind"]+"\n")
    z.writestr("receipt.json",json.dumps(receipt,ensure_ascii=False,indent=2))
    for path,name in deliveries: z.write(path,name)
  elif output.suffix==".json":
   output.write_text(json.dumps({"dataMode":connector.data_mode or "unknown","kind":"insights","request":request,"companies":[{"company":name.split("/")[0],"insights":json.loads(path.read_text())} for path,name in deliveries]},ensure_ascii=False,indent=2))
  else:
   primary=deliveries[0][0]
   shutil.copyfile(primary,output)
   for i,(path,name) in enumerate(deliveries[1:],1):
    attachment=output.with_name(output.stem+f"-attachment{i}.docx")
    if attachment.exists(): raise ValueError("附件路径已存在")
    shutil.copyfile(path,attachment);artifact_paths.append(attachment)
  artifact_paths.insert(0,output)
 receipt["artifacts"]=[{"path":str(p),"sha256":hashlib.sha256(p.read_bytes()).hexdigest(),"bytes":p.stat().st_size,"kind":receipt["kind"]} for p in artifact_paths]
 receipt["evidenceReceipt"]={
  "schema":"agentloop.toolEvidenceReceipt/v1",
  "evidenceKinds":{
   "satisfied":["source_summary","record_counts"] if status in ("success","empty") else [],
   "caveated":["explicit_caveats"] if status=="empty" else [],
   "failed":[] if status in ("success","empty") else ["source_summary"],
  },
  "caveats":["本期无业务记录；说明文件不是正式业务报告。"] if status=="empty" else [],
 }
 (operation/"receipt.json").write_text(json.dumps(receipt,ensure_ascii=False,indent=2))
 return receipt

def main(skill_root):
 parser=argparse.ArgumentParser()
 parser.add_argument("action",choices=["generate"])
 parser.add_argument("--period")
 parser.add_argument("--request-json")
 parser.add_argument("--output")
 args=parser.parse_args()
 try:
  with contextlib.redirect_stdout(sys.stderr):
   if not args.request_json or not args.output: raise ValueError("generate 需要 request-json 和 output")
   result=execute(skill_root,json.loads(args.request_json),args.output)
  print(json.dumps(result,ensure_ascii=False))
  # Empty business data is a completed query with a valid zero-row result. It
  # must not be surfaced to AgentLoop as a process failure (exit code 2).
  return 0 if result.get("status","success") in ("success", "empty") else 2
 except Exception as exc:
  print(json.dumps({"status":"failed","error":str(exc)},ensure_ascii=False));return 2
