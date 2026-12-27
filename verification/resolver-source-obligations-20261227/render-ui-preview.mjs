import { readFile, writeFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { chromium } from "playwright-core";
import { renderMarkdown } from "@zhujun/agentloop-artifact-preview";
import { renderProcess } from "../../packages/agentloop-conversation-ui/process.js";
import { renderHumanLoop as renderInlineHumanLoop } from "../../packages/agentloop-conversation-ui/human-loop.js";
import { liveProgressForEvent } from "../../apps/agentloop-multi-runtime/web/user/projections/assistant-event-projection.js";
import { assistantMessagePresentation, completedArtifactSummary } from "../../apps/agentloop-multi-runtime/web/user/presentation/assistant-message-presentation.js";
import { fallbackToolLabel } from "../../apps/agentloop-multi-runtime/web/user/presentation/tool-label.js";
import { isExecutionLogArtifact,isFinalDeliveryArtifact,artifactVerificationLabel } from "../../apps/agentloop-multi-runtime/web/user/presentation/artifact-display.js";
const source=await readFile("apps/agentloop-multi-runtime/web/user/app.js","utf8");
const code=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
const escapeHtml=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const view=runInNewContext(`${code("function planStepLabel(","function formatDuration(ms)")}
${code("function eventTypeLabel(","function renderMessageFooter(")}
${code("function renderMessage(","\nasync function copyConversationMessage")}
${code("function renderHumanLoop(message)","\nasync function startFromCheckpoint")}\nrenderMessage`,{
 renderProcess,liveProgressForEvent,assistantMessagePresentation,completedArtifactSummary,fallbackToolLabel,
 isExecutionLogArtifact,isFinalDeliveryArtifact,artifactVerificationLabel,
 activeConversation:()=>undefined,selectedAssistantMessage:()=>undefined,projectPlanStatuses:p=>p,
 executionProvenanceParts:()=>[{kind:"model",label:"模型 宝武 DeepSeek"}],availableModels:[],
 formatMessageTime:()=>"12-27 12:57:34",formatConversationDuration:()=>"29.2 秒",
 escapeHtml,formatText:escapeHtml,renderMarkdown,numberValue:v=>typeof v==="number"?v:undefined,stringValue:v=>typeof v==="string"?v:"",
 formatBytes:()=>"1.6 MB",renderInlineHumanLoop,
});
const message={createdAt:1798347425516,completedAt:1798347454268,id:"preview",role:"assistant",status:"failed",text:"",plan:[],events:[{seq:204,type:"run.failed"}],
 partialText:"合并已完成。两个 PDF 文件已合并为一个文件：\n\n- **merged.pdf**（20 页，约 1.6 MB）\n\n合并顺序为：先 2603.16975v1.pdf（14 页），后《关于发布合同管理常见问题及提升合同管理质量的通知.pdf》（6 页）。",
 artifacts:[{id:"merged",path:"merged.pdf",name:"merged.pdf",bytes:1653379,mimeType:"application/pdf",previewable:true,role:"process",
 registration:{status:"registered",versionId:"preview",registeredAt:1,sourceRunId:"preview"}}]};
let markup=view(message);
const image=await readFile("apps/agentloop-multi-runtime/web/shared/assets/xuanwu-mascot-icon.png");
markup=markup.replaceAll("/shared/assets/xuanwu-mascot-icon.png","data:image/png;base64,"+image.toString("base64"));
const css=(await Promise.all([
"apps/agentloop-multi-runtime/web/user/styles/styles.css",
"apps/agentloop-multi-runtime/web/shared/styles/xuanwu.css",
"packages/agentloop-artifact-preview/markdown.css",
"apps/agentloop-multi-runtime/web/user/styles/runtime-overrides.css",
"packages/agentloop-conversation-ui/conversation.css"
].map(p=>readFile(p,"utf8")))).join("\n");
const html=`<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><style>${css}\nbody{height:auto;overflow:auto}.messages{padding:32px 48px}.msg.assistant{max-width:none}.msg-avatar{display:none}.msg-body{width:100%}</style><body><div class="messages">${markup}</div></body></html>`;
await writeFile(new URL("./ui-preview.html",import.meta.url),html);
const browser=await chromium.launch({headless:true,executablePath:"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
try {
 const page=await browser.newPage({viewport:{width:1280,height:650},deviceScaleFactor:1});
 await page.route(/^https?:/,route=>route.abort());
 await page.setContent(html,{waitUntil:"load"});
 await page.screenshot({path:new URL("./ui-preview.png",import.meta.url).pathname,fullPage:true});
 console.log(JSON.stringify({status:"failed",heading:await page.locator(".process-toggle").innerText(),terminalBadgeCount:await page.locator(".live-event-indicator").count(),fileCount:await page.locator("[data-artifact-download]").count()}));
}finally{await browser.close();}
