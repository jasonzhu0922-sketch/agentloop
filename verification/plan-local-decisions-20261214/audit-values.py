"""Acceptance-only reference aggregation; not application routing or defaults."""
import os,sys,json,pathlib
from decimal import Decimal
scripts='/Users/zhujun/coding/data-agent/skills/data-analysis/scripts'
sys.path.insert(0,scripts)
from data_access import load_gateway
from entity_binding import query_plan_from_artifact
base=pathlib.Path('/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live')
folder=next(base.glob('run-5-*'));run=json.loads((folder/'run.json').read_text());run_id=run['id']
workspace=pathlib.Path('/Users/zhujun/coding/data-agent/data/files/workspace/users/user-data-agent-user%3Aadmin%3Ascenario%3Ademo/conversations')/run['conversation_id']
records=json.loads((folder/'producer-results.json').read_text())['results']
prepared=[json.loads(r['payload']['content'])['raw']['structuredContent'] for r in records if r['producer'].get('toolName')=='mcp_semantic_retrieval_prepare_query_context'][-1]
context=json.loads((workspace/prepared['workspace_ref'].removeprefix('@workspace/')).read_text())
os.environ.update(AGENTLOOP_WORKSPACE_ROOT=str(workspace),AGENTLOOP_RUN_ID=run_id,DATA_AGENT_TEMPORAL_CONTEXT=json.dumps(context['plan_seed']['temporal_authority']))
# Reconcile daily reference subtotals independently from the model's UNION totals.
sql="""SELECT '营收' AS metric, je.entry_date AS business_date, SUM(jl.credit) AS amount FROM nl2sql_demo.journal_lines jl JOIN nl2sql_demo.journal_entries je ON jl.entry_id=je.entry_id WHERE jl.account_id='6001' AND je.entry_date>=%s AND je.entry_date<%s GROUP BY je.entry_date UNION ALL SELECT '销售额' AS metric, so.sale_date AS business_date, SUM(soi.quantity*soi.unit_price) AS amount FROM nl2sql_demo.sales_order_items soi JOIN nl2sql_demo.sales_orders so ON soi.sales_order_id=so.sales_order_id WHERE so.status='completed' AND so.sale_date>=%s AND so.sale_date<%s GROUP BY so.sale_date UNION ALL SELECT '合同金额' AS metric, sc.signed_date AS business_date, SUM(sci.quantity*sci.unit_price) AS amount FROM nl2sql_demo.sales_contract_items sci JOIN nl2sql_demo.sales_contracts sc ON sci.contract_id=sc.contract_id WHERE sc.signed_date>=%s AND sc.signed_date<%s GROUP BY sc.signed_date"""
result=load_gateway().execute_sql('demo',sql,['2026-01-01','2027-01-01']*3,{'context_id':context['context_id']},refresh=True,execution_reason='independent_acceptance_daily_reconciliation')
(folder/'independent-audit-query.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,default=str)+'\n')
if result.get('status')!='completed':
 print(json.dumps({'status':result.get('status'),'error':result.get('error')},ensure_ascii=False));sys.exit(2)
rows=result['dataset']['rows'];totals={}
for row in rows: totals[row['metric']]=totals.get(row['metric'],Decimal('0'))+Decimal(str(row['amount']))
executed=[json.loads(r['payload']['content'])['raw']['structuredContent'] for r in records if r['producer'].get('toolName')=='mcp_semantic_retrieval_execute_sql'][-1]
expected={row['metric']:Decimal(str(row['amount'])) for row in executed['dataset']['rows']}
summary={'basis':'independent daily aggregation through the same authorized readonly Gateway and prepared semantic contract','referenceQueryId':result['query_id'],'catalogRevision':result['catalog_revision'],'dailyRows':len(rows),'totals':{k:str(v) for k,v in totals.items()},'modelTotals':{k:str(v) for k,v in expected.items()},'matched':totals==expected,'timeScope':result.get('query_observation',{}).get('time_scope')}
(folder/'numeric-reconciliation.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n');print(json.dumps(summary,ensure_ascii=False));assert summary['matched']
