'use strict';
// 真多进程回归：锁争夺、初始化被越过、活锁老化、硬退出接管、token 校验与并发清理都不误删新持有者。
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process'),crypto=require('crypto');
const P=require('../discovery-publish');
const shaOf=raw=>crypto.createHash('sha256').update(JSON.stringify(raw)+'\n').digest('hex');
const mkRaw=id=>P.build({commit:'a'.repeat(40),generatedAt:'2026-11-26T00:00:00.000Z',items:[{name:id,url:'https://example.com/'+id,ok:true,code:'OK'}]},[]);
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function waitFile(file,ms=15000){ const end=Date.now()+ms; while(!fs.existsSync(file)){ if(Date.now()>=end) throw Error('等待超时: '+file+'；现有: '+fs.readdirSync(path.dirname(file)).join(', ')); sleep(5); } }
function signal(dir,name){ const tmp=path.join(dir,name+'.'+process.pid+'.tmp'); fs.writeFileSync(tmp,'1'); fs.renameSync(tmp,path.join(dir,name)); }
function waitOne(files,ms=15000){ const end=Date.now()+ms; for(;;){ for(const f of files) if(fs.existsSync(f)) return f; if(Date.now()>=end) throw Error('等待超时: '+files.join(' / ')); sleep(5); } }
const gens=dir=>fs.readdirSync(dir).filter(f=>/^\.publish\.lock(\.\d+)?$/.test(f)).sort();

if (process.argv[2]==='worker') {
 const id=process.argv[3], dir=path.resolve(process.argv[4]), mode=process.argv[5], waitMs=Number(process.argv[6]), barrier=path.resolve(process.argv[7]);
 const raw=mkRaw(id), write=fs.writeFileSync, mkdir=fs.mkdirSync, rename=fs.renameSync;
 const under=p=>path.resolve(p).startsWith(dir+path.sep), parentIsDir=p=>path.dirname(path.resolve(p))===dir;
 let heldInit=false,heldClaim=false,heldCrit=false,heldOwner=false,heldEpoch=false;
 function hold(tag,release){ signal(barrier,tag+'-'+id); waitFile(path.join(barrier,release)); }
 if (mode==='init' || mode==='init-critical' || mode==='init-owner') {
  // mkdir 已落盘、owner 尚未原子发布：制造一个真实的初始化窗口。
  fs.mkdirSync=function(p,...args){ const r=mkdir.call(fs,p,...args); if(!heldInit && parentIsDir(p) && /^\.publish\.lock\.\d+$/.test(path.basename(p))) { heldInit=true; hold('init','release-init-'+id); } return r; };
 } else if (mode==='pre-claim') {
  // 都读完同一个陈旧锁、都算好目标代，在 mkdir 前对齐后再同时抢。
  fs.mkdirSync=function(p,...args){ if(!heldClaim && parentIsDir(p) && /^\.publish\.lock\.\d+$/.test(path.basename(p))) { heldClaim=true; hold('ready','go'); } return mkdir.call(fs,p,...args); };
 }
 if (mode==='init-owner') {
  // owner 已 rename 落盘、尚未做全代复核：让旧初始化者停在复核前，给高代完成/释放的机会。
  fs.renameSync=function(src,dst){ const abs=path.resolve(dst), r=rename.call(fs,src,dst); if(!heldOwner && path.basename(abs)==='owner.json' && path.dirname(path.dirname(abs))===dir) { heldOwner=true; hold('owner','release-owner-'+id); } return r; };
 } else if (mode==='hold-epoch') {
  // 本代 epoch 已推进、尚未清理/进入临界区：让高代停在申领点，等低代复活后再继续。
  fs.renameSync=function(src,dst){ const r=rename.call(fs,src,dst); if(!heldEpoch && path.resolve(dst)===path.join(dir,'.publish.epoch')) { heldEpoch=true; hold('epoch','release-epoch-'+id); } return r; };
 }
 if (mode==='critical' || mode==='pre-claim' || mode==='init-critical') {
  // 已持锁进入临界区，在首个快照字节落盘前停住。
  fs.writeFileSync=function(p,...args){ if(!heldCrit && path.basename(p)==='radio-discovery.json' && under(p)) { heldCrit=true; hold('crit','release-'+id); } return write.call(fs,p,...args); };
 }
 let out;
 try { out={ok:true,sha:P.publish(dir,raw,{lockWaitMs:waitMs})}; } catch(e) { out={ok:false,error:String(e && e.message || e)}; }
 const result=path.join(barrier,'result-'+id+'.json'), tmp=result+'.'+process.pid+'.tmp';
 write.call(fs,tmp,JSON.stringify(out)); fs.renameSync(tmp,result);
 process.exit(0);
}

const root=fs.mkdtempSync(path.join(os.tmpdir(),'vradio-publish-lock-')), barrier=path.join(root,'barrier');
fs.mkdirSync(barrier);
const kids=[];
function spawnWorker(id,dir,mode,waitMs){
 let out='',err='';
 const child=cp.spawn(process.execPath,[__filename,'worker',id,dir,mode,String(waitMs),barrier],{stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',d=>{out+=d}); child.stderr.on('data',d=>{err+=d});
 child.done=new Promise(resolve=>{
  let settled=false;
  const timer=setTimeout(()=>{ if(settled) return; settled=true; child.kill(); resolve({timedOut:true,code:null,signal:null,out,err}); },20000);
  child.once('close',(code,signal)=>{ if(settled) return; settled=true; clearTimeout(timer); resolve({timedOut:false,code,signal,out,err}); });
 });
 kids.push(child); return child;
}
async function finish(child){ const r=await child.done; assert(!r.timedOut,'子进程超时 '+(r.out||'')+(r.err||'')); return r; }
function result(id){ const p=path.join(barrier,'result-'+id+'.json'); assert(fs.existsSync(p),'子进程未写结果 '+id); return JSON.parse(fs.readFileSync(p,'utf8')); }
const release=id=>signal(barrier,'release-'+id);
const releaseInit=id=>signal(barrier,'release-init-'+id);

(async()=>{
 try {
  // 1) A 在 owner 落位前被更老的宽限期越过；A 恢复后不能进临界区，也不能删 B 的新锁。
  {
   const dir=path.join(root,'init-race'); fs.mkdirSync(dir);
   const a=spawnWorker('init-a',dir,'init',250); waitFile(path.join(barrier,'init-init-a'));
   const first=path.join(dir,'.publish.lock.1'); assert(fs.existsSync(first));
   const past=new Date(Date.now()-5000); fs.utimesSync(first,past,past);
   const b=spawnWorker('init-b',dir,'critical',5000); waitFile(path.join(barrier,'crit-init-b'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.2']);
   const ownerBefore=JSON.parse(fs.readFileSync(path.join(dir,'.publish.lock.2','owner.json'),'utf8'));
   assert.strictEqual(ownerBefore.pid,b.pid); assert.strictEqual(P.load(dir),null);
   releaseInit('init-a'); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err);
   const ra=result('init-a'); assert.strictEqual(ra.ok,false); assert(/正在发布/.test(ra.error),ra.error);
   assert.deepStrictEqual(gens(dir),['.publish.lock.2'],'旧初始化者恢复后不得删新锁');
   assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.lock.2','owner.json'),'utf8')),ownerBefore);
   assert.strictEqual(P.load(dir),null);
   release('init-b'); const br=await finish(b); assert.strictEqual(br.code,0,br.err);
   const rb=result('init-b'); assert.strictEqual(rb.ok,true,JSON.stringify(rb));
   assert.strictEqual(rb.sha,shaOf(mkRaw('init-b'))); assert.strictEqual(P.load(dir).manifest.sha256,rb.sha);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(),[rb.sha,'current.json','.publish.epoch'].sort());
  }
  // 2) B 已读到 stale 但尚未 mkdir；A 此时恢复并持锁入临界区，B 抢到下一代后必须复核退让，绝不双写。
  {
   const dir=path.join(root,'stale-observer'); fs.mkdirSync(dir);
   const a=spawnWorker('wake-a',dir,'init-critical',5000); waitFile(path.join(barrier,'init-wake-a'));
   const lock1=path.join(dir,'.publish.lock.1'), old=new Date(Date.now()-5000); fs.utimesSync(lock1,old,old);
   const b=spawnWorker('wake-b',dir,'pre-claim',500); waitFile(path.join(barrier,'ready-wake-b'));
   releaseInit('wake-a'); waitFile(path.join(barrier,'crit-wake-a'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.1']); assert.strictEqual(P.load(dir),null);
   signal(barrier,'go');
   const seen=waitOne([path.join(barrier,'crit-wake-b'),path.join(barrier,'result-wake-b.json')],3000);
   assert.strictEqual(seen,path.join(barrier,'result-wake-b.json'),'B 不得在旧初始化者恢复后也进入临界区');
   const br=await finish(b); assert.strictEqual(br.code,0,br.err);
   const rb=result('wake-b'); assert.strictEqual(rb.ok,false); assert(/正在发布/.test(rb.error),rb.error);
   assert.deepStrictEqual(gens(dir),['.publish.lock.1'],'退让者不得删旧初始化者已恢复的锁'); assert.strictEqual(P.load(dir),null);
   release('wake-a'); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err);
   const ra=result('wake-a'); assert.strictEqual(ra.ok,true,JSON.stringify(ra)); assert.strictEqual(ra.sha,shaOf(mkRaw('wake-a')));
    assert.strictEqual(P.load(dir).manifest.sha256,ra.sha); assert.deepStrictEqual(fs.readdirSync(dir).sort(),[ra.sha,'current.json','.publish.epoch'].sort());
  }
  // 3) 活锁即使 mtime/at 很老也不得接管；持有者临界区未结束时第二发布者须超时且不碰现场。
  {
   const dir=path.join(root,'live-old'); fs.mkdirSync(dir);
   const a=spawnWorker('live-a',dir,'critical',5000); waitFile(path.join(barrier,'crit-live-a'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.1']);
   const lock=path.join(dir,'.publish.lock.1'), ownerPath=path.join(lock,'owner.json'), old=new Date(Date.now()-2*60*60*1000);
   const owner=JSON.parse(fs.readFileSync(ownerPath,'utf8')); owner.at=old.toISOString(); fs.writeFileSync(ownerPath,JSON.stringify(owner));
   fs.utimesSync(ownerPath,old,old); fs.utimesSync(lock,old,old);
   const b=spawnWorker('live-b',dir,'none',120); const br=await finish(b); assert.strictEqual(br.code,0,br.err);
   const rb=result('live-b'); assert.strictEqual(rb.ok,false); assert(/正在发布/.test(rb.error),rb.error);
   assert.deepStrictEqual(gens(dir),['.publish.lock.1']); assert.deepStrictEqual(JSON.parse(fs.readFileSync(ownerPath,'utf8')),owner);
   assert(fs.readdirSync(dir).some(f=>/^\.publish-[A-Za-z0-9]{6}$/.test(f)),'失败的争夺者不得清掉持有者暂存'); assert.strictEqual(P.load(dir),null);
   release('live-a'); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err); assert.strictEqual(result('live-a').ok,true);
   assert.deepStrictEqual(gens(dir),[]); assert.strictEqual(P.load(dir).manifest.sha256,shaOf(mkRaw('live-a')));
  }
  // 4) 真硬退出遗留活锁：下一次发布接管、清掉旧锁/暂存并正常提交。
  {
   const dir=path.join(root,'hard-kill'); fs.mkdirSync(dir);
   const a=spawnWorker('kill-a',dir,'critical',5000); waitFile(path.join(barrier,'crit-kill-a'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.1']); const rk=await (a.kill()?a.done:Promise.reject(Error('kill 失败')));
   assert(!rk.timedOut); assert(rk.code!==0||rk.signal,'硬退出不得走正常清理');
   const sha=P.publish(dir,mkRaw('kill-b'));
   assert.strictEqual(sha,shaOf(mkRaw('kill-b'))); assert.strictEqual(P.load(dir).manifest.sha256,sha);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(),[sha,'current.json','.publish.epoch'].sort());
  }
  // 5) 两个清理者都读完同一死锁、同时抢下一代：只有一个进入；失败者超时后不能误删赢家的新锁。
  {
   const dir=path.join(root,'cleaner-race'); fs.mkdirSync(dir);
   const oldAt=new Date(Date.now()-2*60*1000).toISOString(), lock1=path.join(dir,'.publish.lock.1');
   fs.mkdirSync(lock1); fs.writeFileSync(path.join(lock1,'owner.json'),JSON.stringify({v:1,pid:2147483646,at:oldAt,token:'d'.repeat(32)}));
   fs.mkdirSync(path.join(dir,'.publish-ab12cd')); fs.writeFileSync(path.join(dir,'.publish-ab12cd','old'),'x');
   fs.unlinkSync(path.join(barrier,'go')); // 重置上一场景的放行屏障，保证两清理者都停在 mkdir 前
   const a=spawnWorker('race-a',dir,'pre-claim',600), b=spawnWorker('race-b',dir,'pre-claim',600);
   waitFile(path.join(barrier,'ready-race-a')); waitFile(path.join(barrier,'ready-race-b')); signal(barrier,'go');
   const wonPath=waitOne([path.join(barrier,'crit-race-a'),path.join(barrier,'crit-race-b')]);
   const winner=path.basename(wonPath).slice(5), loser=winner==='race-a'?'race-b':'race-a';
   const wc=winner==='race-a'?a:b, lc=loser==='race-a'?a:b, lock2=path.join(dir,'.publish.lock.2');
   assert.deepStrictEqual(gens(dir),['.publish.lock.2']); assert(fs.existsSync(lock2));
   const ownerBefore=JSON.parse(fs.readFileSync(path.join(lock2,'owner.json'),'utf8')); assert.strictEqual(ownerBefore.pid,wc.pid);
   assert(!fs.existsSync(path.join(dir,'.publish-ab12cd')),'持锁者先清掉旧暂存');
   waitFile(path.join(barrier,'result-'+loser+'.json')); const lr=await finish(lc); assert.strictEqual(lr.code,0,lr.err);
   const rl=result(loser); assert.strictEqual(rl.ok,false); assert(/正在发布/.test(rl.error),rl.error);
   assert.deepStrictEqual(gens(dir),['.publish.lock.2'],'并发清理失败者不得删新锁');
   assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(lock2,'owner.json'),'utf8')),ownerBefore);
   release(winner); const wr=await finish(wc); assert.strictEqual(wr.code,0,wr.err);
   const rw=result(winner); assert.strictEqual(rw.ok,true,JSON.stringify(rw)); assert.strictEqual(rw.sha,shaOf(mkRaw(winner)));
    assert.strictEqual(P.load(dir).manifest.sha256,rw.sha); assert.deepStrictEqual(fs.readdirSync(dir).sort(),[rw.sha,'current.json','.publish.epoch'].sort());
  }
  // 6) 释放只认自己的 token：owner 被换成别的 token 时，旧持有者完成发布也不能删锁。
  {
   const dir=path.join(root,'token-guard'); fs.mkdirSync(dir);
   const a=spawnWorker('token-a',dir,'critical',5000); waitFile(path.join(barrier,'crit-token-a'));
   const lock=path.join(dir,'.publish.lock.1'), ownerPath=path.join(lock,'owner.json'), owner=JSON.parse(fs.readFileSync(ownerPath,'utf8'));
   owner.token='f'.repeat(32); fs.writeFileSync(ownerPath,JSON.stringify(owner));
   release('token-a'); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err);
   const ra=result('token-a'); assert.strictEqual(ra.ok,true,JSON.stringify(ra)); assert.deepStrictEqual(gens(dir),['.publish.lock.1'],'token 不匹配时不得删锁');
   assert.strictEqual(JSON.parse(fs.readFileSync(ownerPath,'utf8')).token,'f'.repeat(32)); assert.strictEqual(P.load(dir).manifest.sha256,ra.sha);
   const next=P.publish(dir,mkRaw('token-b')); assert.strictEqual(P.load(dir).manifest.sha256,next);
   assert.deepStrictEqual(gens(dir),[],'死 PID 的旧锁随后可接管清理'); assert(fs.existsSync(path.join(dir,next)));
   assert(!fs.readdirSync(dir).some(f=>f!=='.publish.epoch'&&(f.startsWith('.publish')||f.endsWith('.tmp'))),'接管后无锁/暂存残留');
  }
  // 7) 所有代目录清空后也不能重用旧序号：慢初始者仍可能拿着旧路径恢复，epoch 阻止 ABA 覆盖新锁。
  {
   const dir=path.join(root,'epoch-aba'); fs.mkdirSync(dir);
   const a=spawnWorker('aba-a',dir,'init',700); waitFile(path.join(barrier,'init-aba-a'));
   const first=path.join(dir,'.publish.lock.1'), old=new Date(Date.now()-5000); fs.utimesSync(first,old,old);
   const b=P.publish(dir,mkRaw('aba-b'));
   assert.deepStrictEqual(gens(dir),[]); assert.strictEqual(P.load(dir).manifest.sha256,b);
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,2);
   const c=spawnWorker('aba-c',dir,'init-critical',5000); waitFile(path.join(barrier,'init-aba-c'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.3'],'清空后新锁必须延续 epoch，不能重用 seq1');
   assert(!fs.existsSync(first));
   releaseInit('aba-c'); waitFile(path.join(barrier,'crit-aba-c'));
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,3);
   const lock3=path.join(dir,'.publish.lock.3'), ownerBefore=JSON.parse(fs.readFileSync(path.join(lock3,'owner.json'),'utf8'));
   releaseInit('aba-a'); waitFile(path.join(barrier,'result-aba-a.json')); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err);
   const ra=result('aba-a'); assert.strictEqual(ra.ok,false); assert(/正在发布/.test(ra.error),ra.error);
   assert.deepStrictEqual(gens(dir),['.publish.lock.3'],'旧路径的慢初始者不得覆盖或删除新锁');
   assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(lock3,'owner.json'),'utf8')),ownerBefore);
   assert.strictEqual(P.load(dir).manifest.sha256,b);
   release('aba-c'); const cr=await finish(c); assert.strictEqual(cr.code,0,cr.err);
   const rc=result('aba-c'); assert.strictEqual(rc.ok,true,JSON.stringify(rc)); assert.strictEqual(P.load(dir).manifest.sha256,rc.sha);
   assert.deepStrictEqual(fs.readdirSync(dir).sort(),[b,rc.sha,'current.json','.publish.epoch'].sort());
  }
  // 8) 高代已推进 epoch 后退让前，旧低代写 owner 复活；高代完成释放后，低代不得续用旧代/回退 epoch，只能重新申领更高代。
  {
   const dir=path.join(root,'epoch-resurrect'); fs.mkdirSync(dir);
   const a=spawnWorker('p1-a',dir,'init-owner',10000); waitFile(path.join(barrier,'init-p1-a'));
   const first=path.join(dir,'.publish.lock.1'), old=new Date(Date.now()-2*60*1000); fs.utimesSync(first,old,old);
   const stale2=path.join(dir,'.publish.lock.2'); fs.mkdirSync(stale2);
   fs.writeFileSync(path.join(stale2,'owner.json'),JSON.stringify({v:1,pid:2147483646,at:old.toISOString(),token:'e'.repeat(32)}));
   fs.utimesSync(stale2,old,old);
   const b=spawnWorker('p1-b',dir,'hold-epoch',10000); waitFile(path.join(barrier,'epoch-p1-b'));
   assert.deepStrictEqual(gens(dir),['.publish.lock.1','.publish.lock.2','.publish.lock.3']);
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,3);
   assert.strictEqual(P.load(dir),null);
   releaseInit('p1-a'); waitFile(path.join(barrier,'owner-p1-a'));
   signal(barrier,'release-epoch-p1-b'); const br=await finish(b); assert.strictEqual(br.code,0,br.err);
   const rb=result('p1-b'); assert.strictEqual(rb.ok,true,JSON.stringify(rb)); assert.strictEqual(P.load(dir).manifest.sha256,rb.sha);
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,3);
   assert.deepStrictEqual(gens(dir),['.publish.lock.1'],'高代完成只保留仍未退让的旧低代'); assert.strictEqual(P.load(dir).manifest.sha256,rb.sha);
   signal(barrier,'release-owner-p1-a'); const ar=await finish(a); assert.strictEqual(ar.code,0,ar.err);
   const ra=result('p1-a'); assert.strictEqual(ra.ok,true,JSON.stringify(ra)); assert.strictEqual(ra.sha,shaOf(mkRaw('p1-a')));
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,4,'旧代不能回退 epoch，只能重新申领 seq4');
   assert.deepStrictEqual(gens(dir),[]); assert.strictEqual(P.load(dir).manifest.sha256,ra.sha);
  }
  // 9) 迟到者先读到 stale 并在 mkdir 前停住；赢家完成并释放同一路径后，迟到者不得复用已推进 epoch 的 seq。
  {
   const dir=path.join(root,'epoch-reuse'); fs.mkdirSync(dir);
   const stale2=path.join(dir,'.publish.lock.2'); fs.mkdirSync(stale2);
   fs.writeFileSync(path.join(stale2,'owner.json'),JSON.stringify({v:1,pid:2147483646,at:'2026-11-26T00:00:00.000Z',token:'d'.repeat(32)}));
   try { fs.unlinkSync(path.join(barrier,'go')); } catch (_) {}
   const d=spawnWorker('reuse-d',dir,'pre-claim',10000); waitFile(path.join(barrier,'ready-reuse-d'));
   const won=P.publish(dir,mkRaw('reuse-b')); assert.strictEqual(P.load(dir).manifest.sha256,won);
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,3); assert.deepStrictEqual(gens(dir),[]);
   signal(barrier,'go'); waitFile(path.join(barrier,'crit-reuse-d'));
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,4);
   assert.deepStrictEqual(gens(dir),['.publish.lock.4'],'迟到者不得复用已推进的 seq3');
   release('reuse-d'); const dr=await finish(d); assert.strictEqual(dr.code,0,dr.err);
   const rd=result('reuse-d'); assert.strictEqual(rd.ok,true,JSON.stringify(rd)); assert.strictEqual(P.load(dir).manifest.sha256,rd.sha);
   assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir,'.publish.epoch'),'utf8')).seq,4); assert.deepStrictEqual(gens(dir),[]);
  }
  console.log('discovery-publish-multiprocess: init/live/hard-exit/clean-race/token/epoch-resurrection/reuse passed');
 } finally {
  for (const c of kids) if (c.exitCode===null && c.signalCode===null) { try { c.kill(); } catch (_) {} }
  try { fs.rmSync(root,{recursive:true,force:true}); } catch (_) {}
 }
})().catch(e=>{ console.error(e && e.stack || e); process.exitCode=1; });
