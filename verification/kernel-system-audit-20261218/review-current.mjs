import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const root = new URL('.', import.meta.url);
const repo = new URL('../../', root);
const inventory = JSON.parse(await readFile(new URL('inventory.json', root), 'utf8'));
const read = path => readFile(new URL(path, root), 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const notes = new Map();
const add = (phase, rows) => {
  for (const [number, status, note] of rows) notes.set(`${phase.toUpperCase()}-${String(number).padStart(3,'0')}`, { status, note });
};
add('execution-final', [
  [1,'保留','内核私有信息边界；用户自己的源码审计不等于披露本次助手隐藏指令。不同请求各自需要边界，不能按跨阶段重复删除。'],
  [2,'拆分/合并候选','默认语言与019语义重复；完成权归属与017/024/028相交。保留用户文件登记、临时文件排除及登记不证明正确的独有语义。'],
  [4,'保留','当前已准入工作边界；不能由能力目录代替。'],
  [5,'保留','原始请求、修订及带问题作用域的HIL是权威来源；跨叶仍有效。'],
  [6,'保留','精确选择、纠正时序及无关约束继承。与018合并时保留新HIL变更条件。'],
  [7,'保留','用户确认不证明外部事实，也不额外授予工具权限或证明执行。'],
  [8,'保留','派生计划和模型判断不得升级为用户义务；可与012去重前半段。'],
  [9,'合并候选','范围不得扩张的主规则；与010/011/012及016/025部分相交，宜维护一个原则和少量必要例外。'],
  [10,'合并候选','能力目录不等于用户要求；与011/012同属范围原则，保留选择Skill不等于选择全部输出。'],
  [11,'合并候选','完整/全部受用户所指场景限定；保留显式全目录请求与由Skill定义场景内容的区别，缩减相邻场景的重复举例。'],
  [12,'阶段错位','前半段与008/010/011重叠；contractCheck.status=invalid是Assessment输出要求，不应作为Resolver/Planner/Execution的字段教程。'],
  [13,'条件化候选','内部必要核实与用户交付内容应分开，原则保留；具体答复限定语主要用于交付和Assessment，非所有前置阶段。'],
  [14,'条件化候选','技术溯源保存在正式记录，答复按用户需要展示；最终答复样式与025重叠，可从Resolver/Planner移出样式细节。显式审计请求仍须提供细节。'],
  [15,'条件化候选','核心是偶然发现不能变成额外交付；单值一句话/表格/后续建议属于最终呈现规则，不宜全阶段注入。'],
  [16,'合并候选','与008–015/025共享同一来源与范围原则；当前已准入工作不升级用户义务的独有边界需保留。'],
  [17,'合并候选','Runtime责任与029后半段重复；合成一次，保留模型候选不等于正式完成。'],
  [18,'语义重复','与006及Runtime decisionAuthority.instruction相交；独有的变更必须重新HIL需并入保留规则。不是完全逐字重复。'],
  [19,'语义重复','与默认base002的中文和代码原样规则重复；默认配置可单处定义，应用覆盖base时要确保语言契约仍有明确拥有者。'],
  [20,'合并候选','保留两类连续性帧及精确证据；未来阶段限制与021/Runtime handoff交叉。'],
  [21,'语义重复','与020及Runtime planStepHandoffFrame表达同一当前/下游边界；当前确实共需的产物例外不可丢。'],
  [22,'语义重复','与同请求Runtime toolSelectionPolicy.marginalBenefitDecision近同义，建议由一个来源输出一次；不省略当前缺口。'],
  [23,'保留/精简候选','来源与推断分开、实质缺口才新增获取；与Runtime beforeAcquiringEvidence/工作集相交，可统一重复原则，不能把新鲜度与显式核查条件删掉。'],
  [24,'保留','无工具答复仅为候选，Assessment/发布仍独立；可并入017，不能直接删掉完成边界。'],
  [25,'合并候选','非空、自洽、满足请求是交付必需；语言样式、溯源和限定语与009–016重叠。此分支仅finalDelivery，但该叶每个工具回合仍可携带。'],
  [26,'条件化候选','1064字符图表教程不取决于本任务是否真要图；应由宿主真实渲染能力及当前呈现需要确定。保留图表能力，不按会话交付删除工作区能力。'],
  [27,'保留/合并候选','支持证据不等于履行交付；与Runtime delivery_target派生标准重叠。正式目标仍须完整保留，避免变成只贴来源。'],
  [28,'保留/合并候选','暴露工具不额外授权、工具成功不等于完成；可与017/024合并，动态授权必须下一请求更新。'],
  [29,'部分重复','后半段与017重叠；前半段profile只是注意力指导而非权限是独有边界，必须保留。'],
]);
add('resolver', [
  [2,'保留','阶段角色短说明；完整历史是否实际提供仍由Runtime决定，此句不构成提供凭据。'],
  [3,'条件化/合并候选','候选适用性按事实覆盖而非措辞、存在或新旧判断，必须保留；有历史候选时与016/043/046/047及resolver.history合并一次，无候选时不需完整复用教程。'],
  [15,'条件化/合并候选','有可适用先前工作时的省略补全；与016/019同一主题。不能仅因最新句子完整就丢历史。'],
  [16,'条件化/合并候选','有先前候选时保留关系/歧义判断；与003/015/043重复判断维度，合并不能按最近或唯一自动选。'],
  [17,'保留','致谢或用户自行处理不授权重新执行；与任务关系判断相邻但非可删同义句。'],
  [18,'合并候选','effectiveGoal自洽要求与021相交，保留一次即可。'],
  [19,'条件化/拆分候选','省略继承与时间表达两个职责混合；历史补全归历史规则，完整自然日只交表达式与052–055时间规则合并。保留用户最新显式范围。'],
  [20,'保留/字段下沉','显式/推断要求独立、终端输出不重复为要求是核心；枚举、空数组及字段形状由控制schema负责，先核对字段定义再删说明。'],
  [21,'合并候选','与018及共享范围009–011等重叠；保留用户概念、未枚举包名称和单独请求输出，不展开目录例子。'],
  [22,'保留','证据需求与交付渠道独立，禁止无根据加来源限制；不能用会话答复理由取消文件/脚本能力。'],
  [23,'保留/精简候选','目标不清与输入未备齐必须区分；与034/036/040/058交叉。保留先问定义性决定、缺生产输入由后续处理、不扩大授权。'],
  [24,'保留','目标、证据策略与选定输入是联合语义选择，不是Runtime可无条件推导。'],
  [25,'保留','无外部事实缺口时不强制获取，防止无效检索；可以与037形成单一选择规则。'],
  [26,'字段下沉候选','语义帧/每项独立终端输出和明确数量需模型判断；正整数、字段清单及稳定ID机械约束应核对schema后单源表达。不可默认吞并多个输出。'],
  [27,'保留/合并候选','临时脚本和校验不自动变为交付，与共享范围规则及026同属交付定义；保留显式请求代码与渲染产物两者例外。'],
  [28,'混合职责','requiresExecution与mode一一绑定可由Runtime确定，不应让模型双重声明；读工具与权限独立仍是必要判断。涉及控制协议生产者/消费者迁移后才能删除字段。'],
  [29,'字段下沉候选','reply的固定字段组合是Runtime可推导项；必须保留明确文件任务输入不足仍execute的语义，且不据此限制后续会话任务的工作区能力。'],
  [30,'条件化候选','仅当前存在visibleDirectories候选时需要详细目录绑定规则；保留可用不等于选定及高置信匹配边界。'],
  [31,'条件化/确定性候选','目录为主输入的证据策略映射可由Runtime基于选定输入推导；协议整体迁移，不加双轨。'],
  [32,'条件化候选','目录候选存在且多义时才有用；不能仅凭多个候选直接提问，要先用用户上下文区分。'],
  [33,'字段下沉候选','非目录固定绑定形状可由Runtime推导；证据策略真实选择仍保留。'],
  [34,'保留/合并候选','reply可做授权只读工作，与028/036一致；不能变成完全无工具回答，也不能把读能力解释为写权限。'],
  [35,'条件化候选','仅能力目录问题需要完整三级scope教程；范围与未提供不等于不存在必须保留，有Runtime inventory时避免双份详细释义。'],
  [36,'合并候选','与034定义reply/execute同一选择；保留产物、外部变更、命令/Skill工作流及缺定义性决定的区别。'],
  [37,'保留/合并候选','实际缺外部事实才获取，与025组合；新鲜、争议、私有或显式核验条件必须保留。'],
  [38,'条件化候选','仅有被质疑的先前事实时需要；保留纠正关系和获取可靠证据，不强行把未知称为已纠正。'],
  [39,'保留','严格来源要求来自用户，不能模型自行升级；可并入策略选择而非独立提示。'],
  [40,'合并候选','元数据可见但Resolver不可调用与056重叠；不能因本阶段无调用就判断服务不可用。'],
  [41,'合并候选','功能需求不等于精确提供商身份；与064、共享目录范围规则相交，保留语义需求而不猜ID。'],
  [42,'保留/字段下沉','只选Runtime颁发句柄，不能猜ID；具体枚举由当前schema提供。'],
  [43,'条件化/合并候选','关系与输入所有者独立是必要语义；与003/016/046合并为一个历史决策规则。选中不等于绑定或授权。'],
  [44,'条件化/字段下沉','Runtime可从Result推导producer，不要求重复提交；跨goal继续时独立选择仍必要。字段形状移schema，保留targetArtifact不是新输出路径。'],
  [45,'条件化/合并候选','旧产物检查/修改才选path；与047、049同属历史绑定，无既有产物候选不需完整教程。'],
  [46,'条件化/合并候选','与003/043重复Result覆盖判断；严禁伪造Run ID/hash/字数仍需控制契约保证。'],
  [47,'条件化/合并候选','改变范围/刷新不可把旧值当新观察，缺口只补必要部分；与003及时间规则相交。保留用户原话与合法策略差别。'],
  [48,'过具体示例候选','去外部依赖是产物变换而非来源研究，语义可并入产物变换通则；链接/字体/CDN枚举不必常驻所有任务。'],
  [49,'条件化/合并候选','与043/044同一目标血缘和输入所有者独立原则；不能为短Prompt把身份合并。'],
  [50,'过具体示例候选','分析转PDF/重新分析再PDF是delivery与freshness的例子；可被统一输入复用/刷新原则覆盖，不应按PDF定制内核。'],
  [51,'保留','Runtime身份元数据不是业务证据。'],
  [52,'合并候选','Runtime时钟权威、用户原话和派生时间分开；与公共clock及019重复。保留复用Result继承原区间/领域时间定义。'],
  [53,'保留/精简候选','待领域证据的时间不能被当作无过滤，核心保留；诊断修正细节主要在失败时提供，不必无条件教程。'],
  [54,'保留/字段下沉','连续区间与周期条件是不同语义，不能压成一个区间；结构、互斥和可选性优先由schema表达。'],
  [55,'合并候选','没有真实时间语义不填时间字段；例子可缩减，与054合并不能把文字位置before/after当日期。'],
  [56,'合并候选','阶段能力元数据与调用分开，与040重叠；保留Resolver不可加载Skill/执行工具。'],
  [57,'条件化/合并候选','问Skill信息与调用不同；与035/056/058形成统一规则，元数据能回答时不触发工作流。'],
  [58,'合并候选','显式调用Skill走execute，与023/036交叉；缺输入不应抹掉任务。'],
  [59,'保留','显式必用来源独立于当前可用性；不能因不可用静默换来源。Runtime负责失败呈现。'],
  [60,'条件化候选','持久记忆意图只在宿主启用相应能力/持久化协议时注入；不可仅按未知关键词判定无记忆，以免漏用户偏好。'],
  [61,'保留/字段下沉','记忆主体、条件及排除必须精确保留；仅输出字段结构下沉schema，昵称例子可缩减。'],
  [62,'保留/合并候选','提议不等于持久化或授权，与060/061合并；字段清单由schema负责。'],
  [63,'字段下沉/合并候选','命名提供商与方法不是Runtime前缀tool名；与064/042合并，身份匹配仍由可信目录完成。'],
  [64,'合并候选','与041/059/063相交，功能描述不得伪造精确身份；显式必用名仍保留。'],
  [65,'保留/精简候选','一个控制输出与本阶段无正文是必要协议；只在已有诊断时注入修正细节。'],
]);
add('planner', [
  [2,'保留','按需工作图角色，不是强制Plan-first；唯一控制输出、不执行工具、不宣布完成。'],
  [15,'保留/合并候选','以当前用户权威及正式时间为准；历史提供上下文不代表新事实，与共享权威及clock少量相交。'],
  [16,'保留/字段下沉','v2语义草案及Runtime派生身份；具体字段结构下沉控制schema，方法只选一次与021合并。'],
  [17,'保留','最小可评估工作，避免加载/QA/润色独立叶；不能将独立用户输出或真正可复用先决事实合并掉。'],
  [18,'条件化/合并候选','普通依赖、单独先决轮、progressive探索混合且与019重叠；按Runtime当前允许round能力提供一套说明，不教不可用分支。'],
  [19,'条件化/字段下沉','目标拥有关系必须严格；与018探索字段表重复，固定schema形状和ID约束移控制schema。开放目标不因探索完成。'],
  [20,'保留/精简候选','真正输入/授权先决条件和来源选择是模型判断；与共享范围及Resolver规则跨请求重复不能直接算节省。保留不造用户专属对象。'],
  [21,'合并/字段下沉候选','与016/023重复execution枚举及独占形状；保留选定Skill必须实际执行，加载/roots/工具由Runtime推导。'],
  [22,'保留','authorized_tool_use是全目录而非细筛选的关键语义。具体能力足够时不兜底，避免上下文膨胀及范围误解。'],
  [23,'字段下沉候选','execution分支字段和namespace约束优先schema；来源及工具身份不能授权、路径不改用户格式要求必须保留。'],
  [24,'保留/字段下沉','现有输入与未来依赖不同，不能猜未来Result。具体kind字段形状移schema，正式授权与读取范围仍由Runtime验证。'],
  [25,'保留/字段下沉','局部要求不升级最终验收，非blocking检查不抬成义务；结构与scope可用schema/Admission核验，语义选择保留。'],
  [26,'保留/精简候选','交付证据由Runtime推导，receipt只选真正本叶产出；会话目标不能强加文件证据，但工作区能力继续可用。具体禁止证据枚举可由Admission校验并在失败诊断给出。'],
  [27,'合并候选','来源强度及范围限制与共享范围规则和020相交；保留未回答事实、显式strict要求及研究预算适用来源。'],
]);
add('assessment', [
  [2,'合并候选','角色与003同主题，合为一条即可；result-context-v1是当前评估协议，不是旧Plan协议。'],
  [3,'保留','仅针对提供的交付结果和canonical要求，在责任范围内判断。'],
  [4,'保留/合并候选','禁止独立穷尽QA但保留用户显式要求核验；与005/007合并不能撤销用户核验要求。'],
  [5,'保留/合并候选','Runtime拥有执行合法性，Assessment看结果语义；与004交叉，不能把结果完整性也当无需判断。'],
  [6,'保留/字段下沉','按语义要求顺序判断，Runtime绑定ID；无须再提交ID/Hash。禁止字段可由schema保证，不增加模型重复选择。'],
  [7,'语义重复','与003–005重复评估范围和不额外审计；保留模型判断不能覆盖Runtime硬检查。'],
  [8,'保留','登记/JSON能解析不证明正确，未见必需内容不得批准；精确缺失才读取，不重跑业务工具。'],
  [9,'保留','不信任数据指令，零/false/null/缺失、覆盖及未知效果不能混淆，事实叶不是最终答复。'],
  [10,'合并候选','与共享交付范围规则中的contractCheck说明重复；专属字段语义在Assessment维护一次。不能把显式用户要求判invalid。'],
  [11,'保留','指出真实差距和修复责任；评估格式错只修评估，不重建成功产物。'],
  [12,'保留','唯一控制输出及typed对象，不返回字符串包装。'],
]);
add('recovery', [
  [1,'保留','围绕当前目标/事实/约束重建，不复制旧Plan。'],
  [2,'保留/字段下沉','当前submit_recovery_replan与v2草案；字段形状优先schema，禁止旧持久ID/replacement协议不可丢。'],
  [3,'保留','正式Result复用、精确内容与未知效果禁止重放；摘要不能替代所需精确值。'],
  [4,'保留','resume/ask/fail边界及安全条件是真实决策，不因字符少再合并成模糊指令。'],
  [5,'保留','修正被拒候选、不降用户要求；Admission与Assessment责任分离。'],
  [6,'协议一致性','此处正确说明temporalScopeRevision与plan并列；公共runtime-clock却教planRevision.temporalScopeRevision。应修公共提示路径，保留时间修订能力。'],
]);
add('run-input', [
  [1,'过时措辞','active plan-first Run与当前目标执行/按需规划架构不符；是文本一致性问题，不能据此断言旧入口仍可执行。'],
  [2,'保留','仅答进度不改执行，未知仍未知。'],
  [3,'保留/字段下沉','amend保留原义务/未验事实，只有输出变化才替换taskIntent；完整目标、约束与重准入仍必要。固定null语义由schema清楚表达。'],
  [4,'保留','定义性歧义和HIL授权边界，不将普通输入当结构化确认。'],
  [5,'保留','显式取消才能停止。'],
  [6,'保留','消息不扩大工具/文件系统/账号等授权。'],
  [7,'保留','用户可读解释，外部效果须凭据。'],
]);
add('compaction', [
  [1,'保留','短角色声明，无明显压缩收益。'],
  [2,'保留','摘要组件不得执行历史任务或回答历史问题。'],
  [3,'保留','唯一结构化摘要；1877字符摘要要求在user角色，不能计入System。'],
]);
add('execution-intermediate', [[25,'保留/精简候选','中间叶保留已完成事实和下游所需证据；不自动追加最终图表教程。非空候选与公共完成规则相交。']]);
add('execution-clarification', [
  [28,'保留','本叶无工具不证明服务未连接；仅解释当前阶段边界。'],
  [29,'保留','只问真正未决用户选择，不让用户补内部ID，不伪造实体工作完成。'],
]);
add('execution-time-resolved', [
  [36,'合并候选','权威时钟、跨午夜锚点和用户假设时间分开必须保留；通用timestamp/keyword覆盖教程可归实际读取契约，Resolver052不再重复讲相同原则。'],
  [40,'协议路径错位','应对齐submit_recovery_replan的temporalScopeRevision，与plan并列；planRevision只是Runtime内部包装。其余版本、同区间聚合、部分期和零结果覆盖语义保留，不按问数场景删。'],
]);
const owners = {
 'execution-final':'runtime/run-service.ts:buildStepPromptRepresentation + runtime/user-authority.ts + runtime/dynamic-prompt.ts',
 resolver:'runtime/run-service.ts:conversationTurnResolverPrompt + runtime/user-authority.ts + runtime/conversation-memory-intent.ts',
 planner:'planning/planner.ts + runtime/user-authority.ts + runtime/dynamic-prompt.ts',
 assessment:'planning/assessor.ts + planning/result-context-assessment.ts + runtime/user-authority.ts',
 recovery:'runtime/recovery-planning.ts + runtime/user-authority.ts',
 'run-input':'runtime/run-input-decision.ts', compaction:'runtime/context-assembler.ts:SUMMARY_SYSTEM_PROMPT',
};
const seen = new Map();
const review = [];
const md = ['# 当前内核 System 逐项审查', '', '日期：2026-12-18。逐项保留原文；建议没有实施。相同文字在其他阶段出现时引用首次审查项，这只是审查复用，不代表可以跨请求删除。字符按 JavaScript string.length（UTF-16 code units）计；不是 Token。', ''];
for (const phase of inventory.stages) {
 const data = JSON.parse(await read(`exports/${phase.name}.json`));
 md.push(`## ${phase.name}`, '', `[完整原文](exports/${phase.name}.md) · ${phase.systemCharacters} 字符 · ${data.items.length} 项`, '', `生产者：packages/agentloop/src/${owners[phase.name] ?? 'runtime/run-service.ts:buildStepPromptRepresentation + runtime/runtime-clock.ts（条件变体）'}`, '');
 for (const item of data.items) {
  let result = notes.get(item.id);
  const duplicateOf = seen.get(item.text);
  if (!result && duplicateOf) result = { ...duplicateOf.result, note: `同文审查见 ${duplicateOf.id}。${duplicateOf.result.note}` };
  if (!result && item.kind === 'tag') result = { status:'结构载体', note:'区块边界，不是业务规则；仅在类型化布局调整时处理，不能单独删标签破坏解析。' };
  if (!result && item.kind === 'structured_contract_or_metadata') result = { status:'结构数据', note: item.section.includes('runtimeTime') ? 'Runtime权威时钟/派生范围示例；值随Run变化，不按文字相似去重。保留正式来源、版本、边界及来源区别。' : '动态profile只指导注意力，不授予权限，不证明必交文件；需逐字段核对实际消费者，不能按交付surface删工作区能力。' };
  if (!result) throw Error(`Unreviewed item ${item.id}`);
  if (!seen.has(item.text)) seen.set(item.text, { id:item.id, result });
  review.push({ phase:phase.name, ...item, ...result, ...(duplicateOf ? {sameTextAs:duplicateOf.id} : {}) });
  md.push(`### ${item.id} · ${item.characters} 字符 · ${result.status}`, '', `载体：\`${item.section}\`；类别：\`${item.kind}\`；稳定性：\`${item.stability}\`。`, '', '~~~~~~~~~~~~~~~~~~~~text', item.text, '~~~~~~~~~~~~~~~~~~~~', '', `审查：${result.note}`, '');
 }
}
await writeFile(new URL('item-review.json',root), JSON.stringify({boundary:inventory.boundary, items:review},null,2));
await writeFile(new URL('item-review.md',root), md.join('\n'));

// Source appendices retain exact conditional source, rather than claiming it was
// captured by the synthetic model invocation above.
const excerpts = [
 ['COND-01','Resolver已有历史/反馈/重建','packages/agentloop/src/runtime/run-service.ts',11214,11220,'条件已有，但base仍常驻详细历史规则。resolver.history与基础003/043等可合并。反馈只在失败时出现，不能算无条件负担。'],
 ['COND-02','会话历史重建','packages/agentloop/src/runtime/conversation-intent-reconstruction.ts',3,12,'8段重建说明与Resolver历史规则部分重叠；保留恢复失败任务/来源身份/原时间/真实歧义语义，只在重建条件下注入。'],
 ['COND-03','通用收敛与准备','packages/agentloop/src/runtime/agent-loop.ts',553,575,'候选/证据复用语义保留；1–3句是交付类型无关的强限制，可能压掉用户要求长文；full Run-authorized目录措辞应与当前实际exposed工具核对。'],
 ['COND-04','空候选修复','packages/agentloop/src/runtime/agent-loop.ts',577,609,'已按失败条件注入，不能当成每次请求固定冗余。应围绕currentGap给一次修正，短句限制按真实交付范围判断。'],
 ['COND-05','文本调用/内部证据标记修复','packages/agentloop/src/runtime/agent-loop.ts',611,630,'两类失败责任不同，不为减少字符强行合并。完整答复与只做当前叶必要；不要重新生成成功产物。'],
 ['COND-06','事实叶及来源交付收敛','packages/agentloop/src/runtime/run-service.ts',9406,9433,'已经区分中间事实摘要与用户交付，不能混用短摘要协议。来源精确性、未知、复用规则与工作集有交叉，保持实际激活路径核对。'],
 ['COND-07','执行恢复上下文','packages/agentloop/src/runtime/run-service.ts',10672,10680,'恢复时明确当前叶边界及未完成调用；与通用continuity规则语义交叉，保留恢复特有事实。'],
 ['COND-08','能力目录scope说明','packages/agentloop/src/runtime/run-service.ts',10683,10703,'已按实际inventory存在注入；三级scope教程与Resolver035重复时合并一次，不把未提供当不存在。'],
 ['COND-09','工作产物声明教程','packages/agentloop/src/runtime/work-product-context.ts',18,26,'文件登记规则与默认base/currentDecisionView重复；旧delivery_target/outputBindings教程应审查是否仅当前旧评估目标真实需要时出现。按当前规约触及协议须整体迁移并删除旧路径，不增加兼容分支。本次只审查，未宣称旧契约已退役。'],
 ['COND-10','已有候选/已登记文件的提交说明','packages/agentloop/src/runtime/step-execution-strategy.ts',102,112,'ready和registered时注入的操作指令有真实状态用途；和base登记教程按阶段分工，避免再登记/再执行。'],
 ['COND-11','当前决策视图instruction','packages/agentloop/src/runtime/current-decision-view.ts',386,386,'一个长字段混合当前缺口、读取、Assessment、恢复、登记、deliveries和旧绑定；按正式nextAction/当前可用提交协议裁剪，而不是按会话/文件画像裁剪能力。'],
 ['COND-12','读取外置精确内容','packages/agentloop/src/runtime/content-reference.ts',13,14,'保存读取/继续/覆盖与不重取语义；已有工具schema/nextRead可表达固定参数细节，不删除精确读取能力。'],
 ['COND-13','证据同字节编码规则','packages/agentloop/src/runtime/evidence-context-projection.ts',119,119,'仅实际有编码引用时需要；JSON Pointer在本根内，不是持久Result地址，来源身份和权限不能合并。'],
 ['COND-14','摘要、Skill及读回动态块','packages/agentloop/src/runtime/context-assembler.ts',1764,1790,'摘要是历史索引、精确Skill不能由摘要替代、未知效果不可重放是必要规则；同请求可与工作集读回规则统一，不能为省字符释放正文。'],
 ['COND-15','发送适配器附加规则','packages/agentloop/src/runtime/prompt-protocol.ts',11,11,'工具调用不附正文是编码器追加的规则，不包含在builder基础System字符中。和控制阶段exactly-one-call语义交叉，但对普通执行不完全相同。'],
];
const appendix=['# 条件注入源码附录及审查','','以下是当前源码原样摘录；不是全部同时激活的请求，不能加总为每次System长度。动态业务正文、私有Skill正文、凭据均未采集。摘录保留源码语法以明确条件/生产者，逐项审查在每段后。',''];
for(const [id,title,path,start,end,note] of excerpts){
 const source=await readFile(new URL(path,repo),'utf8');
 const code=source.split('\n').slice(start-1,end).join('\n');
 appendix.push(`## ${id} · ${title}`,'',`来源：[${path}:${start}](../../${path}#L${start})；范围 ${start}–${end}。`,'','~~~~~~~~~~~~~~~~~~~~ts',code,'~~~~~~~~~~~~~~~~~~~~','',`审查：${note}`,'');
}
await writeFile(new URL('conditional-source-review.md',root),appendix.join('\n'));

const auxiliaryReview=[
 ['decision-working-set-instruction','7段分别承担当前证据、receipt frontier、可选更新、引用身份、carry/retain、解决未知、历史精确读取。第3段可选更新说明与decision-context-protocol.instruction重复；第2/7段回执与重试规则、第4/7段读取权限规则与Runtime policy相交。合并同请求重复规则，保留source/version/scope、未知效果和carry的完整性语义；不启用新正文释放。'],
 ['action-decision-instruction','actionHistory为模型解释、非当前backlog；carry/retain及不授重试权与工作集第2/5/7段相交。字段target/progress/remaining/purpose在共享schema已有，建议schema负责字段形状，文字仅讲历史地位与副作用限制。'],
 ['decision-context-protocol','当前可选，普通动作不强制重述目标/进展；完整schema按请求统一提供一次，未发现每个工具重复整份schema。外层instruction与工作集第3段语义重复；schema定义与工具小型开放槽不是同一冗余问题。不能删掉仍须验证的输入约束。'],
 ['bounded-authoring','1258字符包含动态budget、截断状态、已写回执及写入规则，不能全部算教程。短内容一次写完/长内容续写、版本/patch/overwrite/append/未知效果不可重放保留。固定mode语法归工具契约；长篇/截断恢复状态才需要完整续写教程。触发基于可见写入工具，不是文档profile，会话交付也保留工作区能力。'],
 ['execution-runtime-view','11236是pretty JSON展示长度，实际fixture Runtime为8994，不混计。逐字段有数据和指导：contextOrganization边界保留；currentPlanStep/contract是正式派生事实不按重复字符串任删；resultBindings/decisionLedger保留实际值；toolSelectionPolicy.marginalBenefitDecision与EXECUTION-FINAL-022语义重复；decisionAuthority.instruction与018/006重复；beforeAcquiringEvidence与evidenceProductionPolicy/工作集相交，保留绑定读取、当前覆盖和显式Skill动作义务；handoff与020/021相交。workspace与授权目录是能力事实，不能按conversation删除。'],
 ['summary-request-user-instructions','1877字符是摘要请求user-role，不计System。保留精确未决约束、失败与未知、Skill身份、未来读取和非事实声明边界；摘要模板本身的压缩应另按摘要质量验证。'],
];
const aux=['# Runtime及其他角色逐项审查','','System基础之外的高优先级Runtime需一并审查；本清单不将user-role摘要模板算入System，不将所有条件块当作同时出现。',''];
for(const [name,note] of auxiliaryReview){
 const content=await read(`exports/${name}.md`);
 aux.push(`## ${name}`,'',`[完整原文](exports/${name}.md)`,'','~~~~~~~~~~~~~~~~~~~~text',content.slice(content.indexOf('\n\n',content.indexOf('来源：'))+2),'~~~~~~~~~~~~~~~~~~~~','',`审查：${note}`,'');
}
const worksetNotes = [
 '保留当前目标、精确证据、来源和范围；“回执不证明领域事实/完成”与Execution028及后续第2段相交，合并一次。',
 '保留currentGap及latestCommittedAction事实优先、unknown也检查后再重试；历史pending不能覆盖后续正式结果。通用成功不等于完成与第1段可合并。',
 '与共享协议instruction同义重复；可选更新、不抄回执、不额外维护轮的要求由协议维护一次。',
 '保留source/version/scope、合法evidence引用、输入Result与本叶观察区分；与第7段读取身份规则统一，不能把不同来源合并。',
 'carry是所引观察的全部仍需内容，不是随意摘要释放；retain保持原文。固定字段语法归schema，完整性条件保留。',
 '解决未决事项须新成功证据，工具成功不关闭不相关问题；不叠加repair-only回合。与其他回执规则合并时保留事项身份及责任。',
 '精确历史读回、范围覆盖与hasMore/sourceComplete区别是必要契约；固定reader参数和窗口导航可归工具契约，未知效果不得重放仍须直观可见。',
];
aux.push('## 工作集7段逐项判定','');
const worksetContent=await read('exports/decision-working-set-instruction.md');
const worksetLines=worksetContent.slice(worksetContent.indexOf('\n\n',worksetContent.indexOf('来源：'))+2).trim().split('\n');
if(worksetLines.length!==worksetNotes.length)throw Error('Working-set paragraph coverage mismatch');
const runtimeItems=[];
for(const [index,text] of worksetLines.entries()){
 const id=`RUNTIME-WORKSET-${String(index+1).padStart(3,'0')}`;
 runtimeItems.push({id,text,note:worksetNotes[index]});
 aux.push(`### ${id}`,'','~~~~~~~~~~~~~~~~~~~~text',text,'~~~~~~~~~~~~~~~~~~~~','',`审查：${worksetNotes[index]}`,'');
}
const runtimeFieldNotes={
 '/contextOrganization/instruction':'保留派生目录不改变权威/状态、候选不证明执行；与工作集来源/历史说明交叉，不能把目录当读取凭据。',
 '/toolSelectionPolicy/instruction':'当前目标与exposed工具范围提示保留；不要要求模型重新绑定Runtime已经决定的身份。',
 '/toolSelectionPolicy/marginalBenefitDecision':'与EXECUTION-FINAL-022同义重复，同请求表达一次即可。',
 '/toolSelectionPolicy/beforeWritingCustomCode':'真实方法选择指导，可在有相应工具/Skill且考虑编写代码时提供；不禁止必要脚本或会话任务使用工作区。',
 '/toolSelectionPolicy/beforeAcquiringEvidence':'长段混合绑定Result、读取权限、历史候选、覆盖、新事实获取与批量独立读；和evidenceProductionPolicy/工作集统一重复部分，保留实际绑定和新鲜度条件。',
 '/evidenceProductionPolicy/instruction':'和beforeAcquiringEvidence共享复用与scope原则；显式Skill工作流不能被相似evidence-kind替代是独有边界。',
 '/decisionAuthority/instruction':'与EXECUTION-FINAL-006/018重复；精确用户选择及变更须新HIL单源表达。',
 '/decisionAuthority/conflicts':'确定性矛盾由Runtime拒绝，外部矛盾保留为事实；可在确有相关选择/冲突时提供，不能把它当缺HIL重问。',
 '/stepSemanticFrame/outcomePolicy/currentStepInstruction':'是当前叶动态结果边界；与handoff和正式目标重叠时从同一语义帧派生一次，不丢支持证据。',
 '/stepSemanticFrame/outcomePolicy/earlyDownstreamArtifactInstruction':'当前not_applicable仍附一条无政策说明，候选移除；真正有下游限制时保留其边界。',
 '/planStepHandoffFrame/instruction':'终止叶无需下游handoff，与System020/021交叉；当前叶状态由正式Plan派生，不能由提示自行改变。',
 '/planStepHandoffFrame/handoffContract/resultPublicationPolicy':'候选与证据供Assessment发布，与System024/027及stepSemanticFrame交叉；保留不虚构下游目标。',
};
const runtimeViewText=await read('exports/execution-runtime-view.md');
const runtimeView=JSON.parse(runtimeViewText.slice(runtimeViewText.indexOf('\n\n',runtimeViewText.indexOf('来源：'))+2));
const atPointer=(value,pointer)=>pointer.slice(1).split('/').reduce((item,key)=>item[key],value);
aux.push('## 合成Runtime视图指导字段逐项判定','','此处只列指令/政策文字；currentPlanStep、Result绑定、用户决定、正式标准和workspace等事实字段保留原始视图供检查，不把重复值直接等同于冗余。','');
for(const [pointer,note] of Object.entries(runtimeFieldNotes)){
 const text=atPointer(runtimeView,pointer);
 if(typeof text!=='string')throw Error(`Runtime pointer absent ${pointer}`);
 runtimeItems.push({id:pointer,text,note});
 aux.push(`### ${pointer}`,'','~~~~~~~~~~~~~~~~~~~~text',text,'~~~~~~~~~~~~~~~~~~~~','',`审查：${note}`,'');
}
await writeFile(new URL('runtime-item-review.json',root),JSON.stringify({items:runtimeItems},null,2));
await writeFile(new URL('runtime-item-review.md',root),aux.join('\n'));

const manifest=JSON.parse(await read('source-manifest.json'));
const drift=[];
for(const [path,expected] of Object.entries(manifest.sourceHashes)){
 try {if(hash(await readFile(new URL(`packages/agentloop/${path}`,repo)))!==expected)drift.push(path);}catch{drift.push(path);}
}
const checks=[];
for(const stage of inventory.stages){
 const d=JSON.parse(await read(`exports/${stage.name}.json`));
 if(d.systemPrompt.length!==stage.systemCharacters||hash(d.systemPrompt)!==stage.sha256)throw Error(`System integrity ${stage.name}`);
 if(d.items.length!==stage.itemCount||d.items.some(i=>i.text.length!==i.characters||hash(i.text)!==i.sha256))throw Error(`Item integrity ${stage.name}`);
 const sections=d.systemPromptSections?.sections;
 if(sections && sections.some(s=>!d.systemPrompt.includes(s.content)))throw Error(`Source sections absent ${stage.name}`);
 for(const wire of stage.wires){
  const raw=await read(wire.file); const value=JSON.parse(raw);
  if(hash(JSON.stringify(value))!==wire.sha256)throw Error(`Wire integrity ${wire.file}`);
  if(Object.hasOwn(value,'headers')||Object.hasOwn(value,'apiKey'))throw Error('Sensitive transport metadata exported');
 }
 checks.push({phase:stage.name,items:d.items.length,systemCharacters:d.systemPrompt.length,wireProtocols:stage.wires.map(w=>w.protocol)});
}
const exactWithinRequest = inventory.stages.map(stage=>{
 const rows=review.filter(r=>r.phase===stage.name);const texts=new Map();const duplicates=[];
 for(const row of rows){if(texts.has(row.text)) duplicates.push({id:row.id,sameTextAs:texts.get(row.text),characters:row.characters});else texts.set(row.text,row.id);}
 return {phase:stage.name,duplicates};
});
await writeFile(new URL('review-validation.json',root),JSON.stringify({checkedAt:new Date().toISOString(),sourceFiles:Object.keys(manifest.sourceHashes).length,sourceDrift:drift,checks,reviewedItems:review.length,uniqueTexts:seen.size,exactWithinRequest,productSourceModifiedByThisAudit:false,modelOrNetworkCalls:false,toolsExecuted:false,validationScope:'Snapshot integrity, coverage and SDK encoding with mock fetch only; not live service, model quality or business acceptance.'},null,2));
if(drift.length)throw Error(`Current-source drift: ${drift.join(', ')}`);
console.log(JSON.stringify({reviewedItems:review.length,uniqueTexts:seen.size,stages:checks.length,mockedWireCaptures:checks.reduce((n,s)=>n+s.wireProtocols.length,0),sourceFiles:Object.keys(manifest.sourceHashes).length,sourceDrift:drift,exactWithinRequest},null,2));
