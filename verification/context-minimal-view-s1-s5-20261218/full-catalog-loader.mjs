import '../context-minimal-view-s1-20261217/source-loader.mjs';
import {registerHooks} from 'node:module';
// Test-only ablation: the same current version and grants, without current-work filtering.
registerHooks({load(url,context,nextLoad){
 if(url.endsWith('/src/runtime/execution-tool-scope.ts')) return {format:'module',shortCircuit:true,source:`export function executionToolScope({tools}) {return {names:tools.map(t=>t.name),excluded:[],unknownOperations:0,fullCatalogExplicit:false,basis:'verification_full_catalog_ablation'};}`};
 return nextLoad(url,context);
}});
