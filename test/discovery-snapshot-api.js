'use strict';
// C3 端到端演练（回环）：真实发布器 → 真实静态服务 → 真实 Web 加载器。覆盖发布、换代、损坏回退、回滚、残留不可读，
// 以及快照整体缺失或指针损坏时失败关闭且主站照常。只证明隔离与回退机制，不是放行证据（issue #138）。
const assert=require('assert'),fs=require('fs'),path=require('path'),http=require('http'),crypto=require('crypto');
const {boot}=require('./harness/api-client');
require('./harness/web-api').install();
const P=require('../discovery-publish'),S=require('../discovery-sidecar');
Object.defineProperty(globalThis,'crypto',{configurable:true,value:crypto.webcrypto});
// Node 14 无全局 fetch/ReadableStream：整段缓冲后按 reader 协议交给加载器。流式字节上限与超时由单测覆盖。
function fetcher(url,opts){ return new Promise((resolve,reject)=>{ const req=http.get(url,res=>{ const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('error',reject);
  res.on('end',()=>{ const body=Buffer.concat(chunks); let sent=false; resolve({ok:res.statusCode===200,headers:{get:k=>res.headers[String(k).toLowerCase()]||null},body:{getReader:()=>({read:async()=>sent?{done:true}:(sent=true,{done:false,value:body}),cancel:async()=>{},releaseLock(){}})}}); }); });
  req.on('error',reject); if(opts&&opts.signal) opts.signal.addEventListener('abort',()=>req.destroy()); }); }
(async()=>{ const app=await boot();
 try {
  const store=path.join(app.root,'discovery-snapshots'), base='http://127.0.0.1:'+app.port+'/discovery-snapshots', get=p=>app.req('GET',p), pointer=async()=>JSON.parse((await get('/discovery-snapshots/current.json')).body);
  const mk=n=>P.build({commit:'a'.repeat(40),generatedAt:'2026-12-12T00:00:00.000Z',items:[{name:'台 '+n,url:'https://example.com/'+n,ok:true,code:'OK'}]},[]);
  const a=mk('a'), b=mk('b'), shaA=P.publish(store,a), shaB=P.publish(store,b);
  // 发布 → 经真实静态服务读到整代。.json 必须以 application/json 发出：加载器按类型整份拒收。
  assert.deepStrictEqual(await S.loadSnapshot(fetcher,base),b.items,'published snapshot is served and verified');
  const r=await get('/discovery-snapshots/current.json');
  assert.strictEqual(r.status,200); assert.strictEqual(r.headers['content-type'],'application/json; charset=utf-8'); assert.deepStrictEqual(JSON.parse(r.body),{v:1,current:shaB,previous:shaA});
  // 残留不可读：点开头的暂存目录与指针临时文件被静态服务的 dotfile 规则拒绝。
  fs.mkdirSync(path.join(store,'.publish-ab12cd')); fs.writeFileSync(path.join(store,'.publish-ab12cd','radio-discovery.json'),'x'); fs.writeFileSync(path.join(store,'.current.1.0123456789abcdef.tmp'),'{}');
  for (const p of ['/.publish-ab12cd/radio-discovery.json','/.current.1.0123456789abcdef.tmp','/.publish.epoch']) assert.strictEqual((await get('/discovery-snapshots'+p)).status,403,p);
  // 当前代字节被改：服务照常把坏文件发出去，校验在读者侧完成 → 回退上一代。
  fs.writeFileSync(path.join(store,shaB,'radio-discovery.json'),'broken');
  assert.deepStrictEqual(await S.loadSnapshot(fetcher,base),a.items,'corrupt current falls back over real HTTP');
  // 回滚：指针切回上一代，损坏的当前代不留作回退位。
  assert.strictEqual(P.rollback(store),shaA); assert.deepStrictEqual(await pointer(),{v:1,current:shaA,previous:null}); assert.deepStrictEqual(await S.loadSnapshot(fetcher,base),a.items);
  // 同名坏代不得被悄悄修补；修复字节后可重新发布，指针与残留一并回到规范形态。
  assert.throws(()=>P.publish(store,b),/同名快照不完整或损坏/);
  fs.writeFileSync(path.join(store,shaB,'radio-discovery.json'),JSON.stringify(b)+'\n');
  assert.strictEqual(P.publish(store,b),shaB); assert.deepStrictEqual(await S.loadSnapshot(fetcher,base),b.items);
  assert.deepStrictEqual(fs.readdirSync(store).sort(),[shaA,shaB,'current.json','.publish.epoch'].sort(),'retry leaves only generations, the pointer and the lock epoch');
  // 独立失败隔离：快照整体缺失、指针损坏、指针越界、指针版本未知 → 加载器一律返回空且不抛，主站照常。
  const cases=[
    [()=>fs.rmSync(store,{recursive:true,force:true}),'missing store'],
    [()=>{ fs.mkdirSync(store,{recursive:true}); fs.writeFileSync(path.join(store,'current.json'),'{bad'); },'corrupt pointer'],
    [()=>fs.writeFileSync(path.join(store,'current.json'),JSON.stringify({v:1,current:'../../server.js',previous:null})),'traversal pointer'],
    [()=>fs.writeFileSync(path.join(store,'current.json'),JSON.stringify({v:2,current:shaA})),'unknown pointer version']];
  for (const [setup,label] of cases) { setup(); assert.deepStrictEqual(await S.loadSnapshot(fetcher,base),[],label); assert.strictEqual((await get('/')).status,200,label+': main site unaffected'); }
  console.log('discovery-snapshot-api: publish -> static server -> loader drill passed');
 } finally { await app.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
