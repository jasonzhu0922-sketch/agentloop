import {createRequire} from 'node:module';
import {writeFile} from 'node:fs/promises';
const require=createRequire('/Users/zhujun/coding/data-agent/package.json');
const {createClient}=require('redis');
const stores=[];
for(const db of [0,1]){
 const client=createClient({url:`redis://127.0.0.1:6379/${db}`,socket:{connectTimeout:3000,reconnectStrategy:false}});
 client.on('error',()=>{});await client.connect();
 for await(const batch of client.scanIterator({MATCH:'*:native-v2:i:runs:all:*:members',COUNT:100})){
  for(const key of Array.isArray(batch)?batch:[batch]){
   const prefix=key.slice(0,key.indexOf(':i:runs:all:'));
   stores.push({db,prefix,runs:await client.sCard(key)});
  }
 }
 await client.close();
}
await writeFile(new URL('stores.json',import.meta.url),JSON.stringify(stores,null,2),{mode:0o600});
console.log(JSON.stringify(stores));
