"""Independent read-only business checks; no model Plan or generated SQL is reused."""
import sys,json,hashlib
from pathlib import Path
from decimal import Decimal
root=Path('/Users/zhujun/coding/data-agent/skills/data-analysis')
sys.path.insert(0,str(root/'scripts'))
from runtime_config import connections
from gateway.database_connection import connect
from gateway.scenarios import scenario_scope
from gateway.database import execute_approved
from gateway.store import CatalogStore
cfg=connections()
queries={
 'Q1-demo':('demo',"SELECT SUM(line_amount) AS sales_amount,COUNT(*) AS order_count FROM (SELECT o.sales_order_id,SUM(i.quantity*i.unit_price) AS line_amount FROM nl2sql_demo.sales_orders o JOIN nl2sql_demo.sales_order_items i ON i.sales_order_id=o.sales_order_id WHERE o.status=%s AND o.sale_date >= %s AND o.sale_date < %s GROUP BY o.sales_order_id) AS by_order",['completed','2025-01-01','2026-01-01']),
 'Q2-revenue':('demo',"SELECT SUM(entry_credit) AS revenue FROM (SELECT je.entry_id,SUM(jl.credit) AS entry_credit FROM nl2sql_demo.journal_entries je JOIN nl2sql_demo.journal_lines jl ON jl.entry_id=je.entry_id WHERE jl.account_id=%s AND je.entry_date >= %s AND je.entry_date < %s GROUP BY je.entry_id) AS by_entry",['6001','2025-01-01','2026-01-01']),
 'Q2-contract':('demo',"SELECT SUM(contract_total) AS contract_amount FROM (SELECT sc.contract_id,SUM(sci.quantity*sci.unit_price) AS contract_total FROM nl2sql_demo.sales_contracts sc JOIN nl2sql_demo.sales_contract_items sci ON sci.contract_id=sc.contract_id WHERE sc.signed_date >= %s AND sc.signed_date < %s GROUP BY sc.contract_id) AS by_contract",['2025-01-01','2026-01-01']),
}
with scenario_scope({'id':'demo','binding':cfg['query_databases']['demo']}):
 current_config=CatalogStore(cfg).load_config()
 def find_definitions(v,path=''):
  found=[]
  if isinstance(v,dict):
   if any(v.get(k) in ['销售额','营收','合同金额'] for k in ['name','term','label']):found.append({'path':path,'definition':v})
   for k,x in v.items():found+=find_definitions(x,path+'/'+k)
  elif isinstance(v,list):
   for i,x in enumerate(v):found+=find_definitions(x,path+'/'+str(i))
  return found
 definitions=find_definitions(current_config)
 catalog_revision=CatalogStore.semantic_revision("demo",current_config)
output={'source':'current authorized catalog and independent read-only query','catalog_revision':catalog_revision,'definitions':definitions,'checks':{}}
for name,(scenario,sql,params) in queries.items():
 with scenario_scope({'id':scenario,'binding':cfg['query_databases'][scenario]}):
  from gateway.query_policy import validate_query
  validate_query(sql)
  result=execute_approved(sql,params,{})
  output['checks'][name]={'sql':sql,'params':params,'result':result}
print(json.dumps(output,ensure_ascii=False,default=str))
