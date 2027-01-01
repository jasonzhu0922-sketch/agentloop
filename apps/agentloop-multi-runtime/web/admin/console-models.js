import { imageModelsMarkup, bindImageModels } from "./image-models.js";
import {escape as e, icon, badge, dateTime} from './console-ui.js';
import {card,search} from './console-views.js';
const $=id=>document.getElementById(id);
export function createModelsController({api,perform,notify,openForm,confirm}){
 let snapshot;
 function view(){return '<div id="model-content"><div class="loading"><span class="spinner"></span><p>正在读取模型配置…</p></div></div>';}
 async function load(){snapshot=await api('/models');render();}
 async function commit(configuration,credentials={}){snapshot=await api('/models',{expectedRevision:snapshot.revision,configuration,credentials});render();notify('模型配置 v'+snapshot.revision+' 已保存');}
 function effective(id){const c=snapshot.configuration,m=c.models[id],p=c.providers[m.providerKey];return {...p,...m,key:id,configured:snapshot.credentialConfigured[m.providerKey]};}
 function render(){
  const config=snapshot.configuration,models=Object.keys(config.models).sort((a,b)=>Number(b===config.defaultModelKey)-Number(a===config.defaultModelKey)),schema=snapshot.editorSchema;
  const current=effective(config.defaultModelKey);
  $('model-content').innerHTML=`<section class="model-default-summary"><div><span>默认对话模型</span><strong>${e(current.displayName||current.key)}</strong><p>所有 Agent 共用对话模型目录。生图服务按 Agent 单独绑定。</p></div>${badge('配置版本 v'+snapshot.revision,'blue')}</section>
  ${imageModelsMarkup(snapshot.images)}
  ${card('对话模型','编辑模型连接与调用参数，密钥仅保存在服务端',`<div class="toolbar">${search('model-search','搜索名称、模型 ID 或服务地址')}<span class="muted small" id="model-count"></span></div><div class="model-list-head"><span>模型</span><span>接入服务</span><span>服务地址</span><span>操作</span></div><div id="model-list"></div><div id="model-empty" class="empty-state" hidden>没有匹配的模型</div>`,`<button class="primary" id="new-model">${icon('plus')}新增模型</button>`)}
  <div class="note">${icon('shield')}已有 Run 保持原配置版本。修改连接或执行参数会生成新的模型标识；所有 Agent 的新任务自动使用最新目录。密钥轮换不会改动模型策略。前缀缓存布局请在<a href="/admin/evaluation">运行设置</a>中统一配置。</div><p class="muted small">v${snapshot.revision} · 更新于 ${dateTime(snapshot.updatedAt)} · 保存配置不代表供应商连通性已验证。</p>`;
  bindImageModels(snapshot.images, {api,perform,notify,openForm,confirm,update:images=>{snapshot.images=images;render();}});
  const draw=()=>{const query=$('model-search').value.trim().toLowerCase();const filtered=models.filter(id=>{const m=effective(id);return [m.displayName,m.providerModel,m.baseUrl,m.kind].some(v=>String(v||'').toLowerCase().includes(query));});
   $('model-count').textContent=`${filtered.length} / ${models.length} 个模型`;$('model-empty').hidden=filtered.length>0;
   $('model-list').innerHTML=filtered.map(id=>{const m=effective(id);return `<article class="model-row" data-model-key="${e(id)}"><div class="model-identity"><div><button class="model-name" data-edit-model="${e(id)}">${e(m.displayName||id)}</button>${id===config.defaultModelKey?badge('默认','green'):''}</div><code>${e(m.providerModel)}</code></div><div class="model-provider"><span>${e(schema.providers.find(p=>p.id===m.kind)?.label||m.kind)}</span><small>${m.configured?'密钥已配置':'未配置密钥'} · ${e(m.protocol||'chat-completions')}</small></div><div class="model-address" title="${e(m.baseUrl)}">${e(m.baseUrl)}</div><div class="model-row-actions"><button data-edit-model="${e(id)}">编辑</button><button class="link-button" data-rotate-model="${e(id)}">轮换密钥</button>${id!==config.defaultModelKey?`<button class="link-button" data-default-model="${e(id)}">设为默认</button><button class="link-button text-danger" data-delete-model="${e(id)}">删除</button>`:''}</div></article>`;}).join('');
  };$('model-search').oninput=draw;draw();$('new-model').onclick=()=>form();
  $('model-list').onclick=event=>{const button=event.target.closest('[data-edit-model],[data-rotate-model],[data-default-model],[data-delete-model]');if(!button)return;const d=button.dataset;
   if(d.editModel)return form(d.editModel);
   if(d.rotateModel){const model=config.models[d.rotateModel];return openForm({title:'轮换 API Key',description:'替换此连接使用的密钥。后续调用包含固定旧版本的 Run 会使用新密钥；原模型参数保持不变。',fields:'<label>新 API Key<input id="rotation-key" type="password" autocomplete="new-password" required maxlength="8192"></label>',action:async()=>{const secret=$('rotation-key').value;$('rotation-key').value='';await commit(structuredClone(config),{[model.providerKey]:secret});}});}
   if(d.defaultModel)return void perform(async()=>{const next=structuredClone(config);next.defaultModelKey=d.defaultModel;next.defaultProvider=next.models[d.defaultModel].providerKey;await commit(next);},button);
   return void confirm({title:'删除模型',description:`从新配置中删除「${effective(d.deleteModel).displayName}」。历史 Run 和已固定版本保留，默认模型不可删除。`,label:'确认删除',danger:true,action:async()=>{const next=structuredClone(config);delete next.models[d.deleteModel];prune(next);await commit(next);}});
  };
 }
 function prune(config){const used=new Set(Object.values(config.models).map(m=>m.providerKey));for(const id of Object.keys(config.providers))if(!used.has(id))delete config.providers[id];}
 function form(id){
  const config=snapshot.configuration,prior=id?effective(id):{},schema=snapshot.editorSchema;
  const provider=schema.providers.find(p=>p.id===prior.kind)||schema.providers[0];
  const select=(key,label,options,value)=>`<label>${label}<select id="${key}">${options.map(o=>`<option value="${e(o.value)}" ${o.value===value?'selected':''}>${e(o.label)}</option>`).join('')}</select></label>`;
  const field=key=>{const spec=schema.fields.find(f=>f.key===key),value=prior[key]??({reasoning:'provider-default',contextWindowTokens:128000,maxOutputTokens:8192,reasoningVisibility:'visible'}[key]??'');return spec.type==='select'?select(key,spec.label,spec.options,value):`<label>${spec.label}<input id="${key}" type="number" min="${spec.min}" max="${spec.max}" step="${spec.step}" value="${e(value)}" ${key==='temperature'?'placeholder="服务默认"':key==='timeoutMs'?`placeholder="${e(spec.placeholder||'')}"`:'required'}>${key==='timeoutMs'&&spec.hint?`<small>${e(spec.hint)}</small>`:''}</label>`;};
  openForm({title:id?`编辑 · ${prior.displayName}`:'新增模型',description:'配置模型的接入服务和标准调用参数。',submit:'保存模型',fields:`<div class="field-grid"><label>展示名称<input id="model-name" required maxlength="160" value="${e(prior.displayName||'')}"></label><label>服务模型 ID<input id="model-upstream" required maxlength="160" value="${e(prior.providerModel||'')}"></label>${select('model-kind','接入服务',schema.providers.map(p=>({value:p.id,label:p.label})),provider.id)}${select('model-protocol','调用协议',provider.protocols.map(p=>({value:p,label:p})),prior.protocol||provider.defaultProtocol)}<label>Base URL<input id="model-url" type="url" required value="${e(prior.baseUrl||provider.baseUrl)}"></label><label>API Key${prior.configured?'（已配置，留空保持不变）':''}<input id="model-secret" type="password" autocomplete="new-password" maxlength="8192"></label>${field('temperature')}${field('reasoning')}</div><details class="model-advanced"><summary>高级参数</summary>${id?`<p class="muted small">平台模型标识：<code>${e(id)}</code> · 配置版本 v${snapshot.revision}</p>`:''}<div class="field-grid">${field('contextWindowTokens')}${field('maxOutputTokens')}${field('timeoutMs')}</div><label>服务商 SDK 扩展参数（JSON）<textarea id="model-options" rows="4" spellcheck="false">${e(JSON.stringify(prior.providerOptions||{},null,2))}</textarea></label><p class="muted small">显式 SDK 思考选项优先于统一思考强度。思考过程展示仅影响界面，不会关闭思考。</p>${field('reasoningVisibility')}</details><label class="checkbox"><input id="model-is-default" type="checkbox" ${id===config.defaultModelKey?'checked':''}>设为默认模型</label><p class="muted small">密钥仅保存在服务端。更换接入服务或地址时请重新填写密钥。</p>`,action:async()=>{
   let options;try{options=JSON.parse($('model-options').value);}catch{throw Error('服务商扩展参数需要有效 JSON');}if(!options||Array.isArray(options)||typeof options!=='object'||Object.keys(options).some(k=>schema.reservedProviderOptions.includes(k)))throw Error('SDK 扩展参数不能覆盖连接、消息、工具和通用字段');
   const priorProvider=id?config.providers[config.models[id].providerKey]:{};
   const nextProvider={...priorProvider,kind:$('model-kind').value,baseUrl:$('model-url').value,protocol:$('model-protocol').value,defaultModel:$('model-upstream').value};
   delete nextProvider.apiKey;
   const connectionChanged=!id||nextProvider.kind!==prior.kind||nextProvider.baseUrl!==prior.baseUrl;
   let key=id||`model-${crypto.randomUUID().slice(0,8)}`,providerKey=id?config.models[id].providerKey:`provider-${crypto.randomUUID().slice(0,8)}`;
   const model={...(id?config.models[id]:{}),providerKey,providerModel:$('model-upstream').value,displayName:$('model-name').value};
   const defaults={reasoning:'provider-default',contextWindowTokens:128000,maxOutputTokens:8192,reasoningVisibility:'visible'};
   for(const field of ['contextWindowTokens','maxOutputTokens','reasoning','reasoningVisibility','temperature','timeoutMs']){
    const raw=$(field).value,previous=String(prior[field]??defaults[field]??'');
    if(id&&raw===previous)continue;
    if(field==='timeoutMs'){
     if(raw==='')delete model.timeoutMs;
     else model.timeoutMs=Number(raw);
     continue;
    }
    if(field==='reasoning'){
     // A selected standard level replaces inherited and model-local legacy controls.
     for(const key of ['reasoningEffort','thinkingMode','thinkingEffort','enableThinking','planningThinkingMode']){delete model[key];delete nextProvider[key];}
    }
    if(raw===''){delete model[field];delete nextProvider[field];}
    else model[field]=['temperature','contextWindowTokens','maxOutputTokens'].includes(field)?Number(raw):raw;
   }
   if(!id||JSON.stringify(prior.providerOptions||{})!==JSON.stringify(options))model.providerOptions=options;
   // Preserve imported compatibility fields. Standard UI values are always model-level overrides.
   if(id&&config.models[id].promptLayout)model.promptLayout=config.models[id].promptLayout;
   const signature=(p,m)=>{const value={...p,...m};for(const k of ['providerKey','displayName','defaultModel','apiKeyEnv','apiKey'])delete value[k];return JSON.stringify(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)));};
   const semanticChanged=id&&signature(priorProvider,config.models[id])!==signature(nextProvider,model);
   if(semanticChanged){key=`model-${crypto.randomUUID().slice(0,8)}`;providerKey=`provider-${crypto.randomUUID().slice(0,8)}`;model.providerKey=providerKey;}
   if(connectionChanged)delete nextProvider.apiKeyEnv;
   const next=structuredClone(config);next.providers[providerKey]=nextProvider;next.models[key]=model;
   if(id&&key!==id)delete next.models[id];
   if($('model-is-default').checked||id===config.defaultModelKey){next.defaultModelKey=key;next.defaultProvider=providerKey;}
   let secret=$('model-secret').value;$('model-secret').value='';
   if(!secret&&!connectionChanged&&providerKey!==config.models[id]?.providerKey){
    // Reusing credentials across model-only edits requires an unchanged service identity and reference.
    nextProvider.apiKeyEnv=priorProvider.apiKeyEnv;
   }
   prune(next);await commit(next,secret?{[providerKey]:secret}:{});
  }});
  const credentials=()=>{$('model-secret').required=!prior.configured||$('model-kind').value!==prior.kind||$('model-url').value!==prior.baseUrl;};
  $('model-kind').onchange=()=>{const selected=schema.providers.find(p=>p.id===$('model-kind').value);$('model-protocol').innerHTML=selected.protocols.map(p=>`<option>${e(p)}</option>`).join('');$('model-protocol').value=selected.defaultProtocol;$('model-url').value=selected.baseUrl;$('model-options').value='{}';credentials();};$('model-url').oninput=credentials;credentials();
 }
 return {view,load};
}
