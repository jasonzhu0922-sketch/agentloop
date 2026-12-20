import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
const target=new URL('../../packages/agentloop/src/tools/result-tool.ts',import.meta.url).href;
const replacement=new URL('./result-tool-candidate.ts',import.meta.url);
registerHooks({load(url,context,next){const result=next(url,context);return url===target?{...result,source:readFileSync(replacement,'utf8')}:result;}});
