import {registerHooks} from 'node:module';
const root=new URL('../../packages/agentloop/',import.meta.url).href;
const build=new URL('./'+(process.env.TEST_KERNEL_BUILD??'before')+'/',import.meta.url).href;
registerHooks({resolve(spec,ctx,next){
 if (spec==='@zhujun/agentloop')return next(build+'index.js',ctx);
 const r=next(spec,ctx);
 const local=new URL('../agentloop-local-runtime/',root).href;
 if(r.url.startsWith(local+'dist/') || r.url.startsWith(local+'src/'))return next(new URL('./local/'+r.url.slice(local.length).replace(/^(dist|src)\//,'').replace(/\.ts$/,'.js'),import.meta.url).href,ctx);
 if(r.url.includes('/node_modules/@zhujun/agentloop/dist/'))return next(build+r.url.split('/node_modules/@zhujun/agentloop/dist/').at(-1),ctx);
 if(r.url.startsWith(root+'src/')&&r.url.endsWith('.ts'))return next(build+r.url.slice((root+'src/').length).replace(/\.ts$/,'.js'),ctx);
 if (r.url.startsWith(root+'dist/'))return next(build+r.url.slice((root+'dist/').length),ctx);
 return r;
}});
