import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,nextResolve){
 if(specifier==='@zhujun/agentloop')return{url:'file:///private/tmp/continuous-control-package/dist/index.js',shortCircuit:true};
 return nextResolve(specifier,context);
}});
