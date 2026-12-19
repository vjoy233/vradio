'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const P=require('../discovery-publish');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vradio-c3-'));
const sha='a'.repeat(40), stamp='2026-11-26T00:00:00.000Z';
const mk=(url)=>({commit:sha,generatedAt:stamp,items:[{name:'test',url,ok:true,code:'OK'}]});
try {
 assert.throws(()=>P.build(mk('https://example.com/a'),['https://example.com/a']));
 assert.throws(()=>P.build({...mk('https://example.com/a'),items:[{name:'x',url:'https://example.com/a',ok:true,code:'NETWORK'}]},[]));
 const a=P.build(mk('https://example.com/a'),[]),b=P.build(mk('https://example.com/b'),[]);
 const first=P.publish(root,a), second=P.publish(root,b);
 assert.equal(P.load(root).manifest.sha256,second);
 fs.writeFileSync(path.join(root,second,'radio-discovery.json'),'broken');
 assert.equal(P.load(root).manifest.sha256,first);
 assert.throws(()=>P.publish(root,b));
 assert.equal(P.load(root).manifest.sha256,first);
 fs.mkdirSync(path.join(root,'orphan')); fs.writeFileSync(path.join(root,'orphan','manifest.json'),'incomplete');
 assert.equal(P.load(root).manifest.sha256,first);
 // 发布器只落归一化对象；任一非法条目/越界时间都不得留下内容地址或暂存残留。
 const direct={v:1,source:'recommended-radio-streams',license:'CC0-1.0',commit:sha,generatedAt:stamp,items:[
   {name:'  clean  ',url:'https://example.com/c',genre:' ambient ',upstream:'recommended-radio-streams',commit:sha,extra:'drop'}
 ]};
 const cleanDir=path.join(root,'clean'), cleanSha=P.publish(cleanDir,direct);
 const saved=JSON.parse(fs.readFileSync(path.join(cleanDir,cleanSha,'radio-discovery.json'),'utf8'));
 assert.deepStrictEqual(saved.items[0],{name:'clean',url:'https://example.com/c',genre:'ambient',upstream:'recommended-radio-streams',commit:sha});
 assert(!('extra' in saved.items[0]));
 const badDir=path.join(root,'bad-input');
 assert.throws(()=>P.publish(badDir,{...direct,items:[direct.items[0],{...direct.items[0],name:'bad',url:'file:///tmp/x'}]}));
 assert.throws(()=>P.publish(badDir,{...direct,generatedAt:'2026-11-26T00:00:00Z'}));
 assert(!fs.existsSync(badDir),'失败发布不得先创建目标目录');
 const many=Array.from({length:301},(_,i)=>({...direct.items[0],url:'https://example.com/'+i}));
 const manyDir=path.join(root,'too-many');
 assert.throws(()=>P.publish(manyDir,{...direct,items:many}));
 assert(!fs.existsSync(manyDir),'超过 300 条不得创建目标目录');
 // —— 跨进程单写者锁（代目录）：活锁即使很老也不得被接管；新鲜残缺锁等待宽限期；死锁才可越过 ——
 const lockDir=path.join(root,'lock'); fs.mkdirSync(lockDir);
 const gen1=path.join(lockDir,'.publish.lock.1'), owner1=path.join(gen1,'owner.json'), old=new Date(Date.now()-2*60*60*1000);
 const owner=(pid,token)=>({v:1,pid,at:old.toISOString(),token:token.repeat(32)});
 fs.mkdirSync(gen1); fs.writeFileSync(owner1,JSON.stringify(owner(process.pid,'a')));
 fs.utimesSync(owner1,old,old); fs.utimesSync(gen1,old,old);
 assert.throws(()=>P.publish(lockDir,a,{lockWaitMs:60}),/正在发布/);
 assert.strictEqual(JSON.parse(fs.readFileSync(owner1,'utf8')).token,'a'.repeat(32),'活锁不得被清或改写'); assert.strictEqual(P.load(lockDir),null);
 // 无 owner 的目录是初始化中的锁，刷新时也要先拒绝；宽限期过后才越过，且不得删除别人仍在写的目录。
 const fresh=path.join(root,'fresh-lock'); fs.mkdirSync(fresh); fs.mkdirSync(path.join(fresh,'.publish.lock.1'));
 assert.throws(()=>P.publish(fresh,a,{lockWaitMs:60}),/锁初始化中/);
 assert(fs.existsSync(path.join(fresh,'.publish.lock.1')),'初始化宽限期内的锁不得被清');
 const stale=new Date(Date.now()-11*60*1000); fs.utimesSync(path.join(fresh,'.publish.lock.1'),stale,stale);
 assert.strictEqual(P.publish(fresh,a),first);
 assert.deepStrictEqual(fs.readdirSync(fresh).filter(f=>/^\.publish\.lock/.test(f)),[],'越过残缺锁后必须清掉旧代与自己的锁');
 // 代际记录只增不减：读不懂就不能退回 seq1，否则旧路径可能被重建，暂停的旧初始者会写进新持有者的目录。
 const badEpoch=path.join(root,'epoch-bad'); fs.mkdirSync(badEpoch); fs.writeFileSync(path.join(badEpoch,'.publish.epoch'),'{bad');
 assert.throws(()=>P.publish(badEpoch,a),/代际记录损坏/); assert(!fs.existsSync(path.join(badEpoch,'current.json')));
 fs.writeFileSync(path.join(badEpoch,'.publish.epoch'),JSON.stringify({v:1,seq:-1}));
 assert.throws(()=>P.publish(badEpoch,a),/代际记录无效/); assert(!fs.existsSync(path.join(badEpoch,'current.json')));
 // 固定旧锁路径也保留迁移兼容：新鲜的残缺旧锁等待，进入宽限期后才清掉。
 const legacyDir=path.join(root,'legacy-lock'), legacy=path.join(legacyDir,'.publish.lock'); fs.mkdirSync(legacyDir); fs.writeFileSync(legacy,'');
 assert.throws(()=>P.publish(legacyDir,a,{lockWaitMs:60}),/锁初始化中/); assert(fs.existsSync(legacy));
 fs.utimesSync(legacy,stale,stale); assert.strictEqual(P.publish(legacyDir,a),first); assert(!fs.existsSync(legacy));
 fs.writeFileSync(legacy,JSON.stringify(owner(2147483646,'c'))); assert.strictEqual(P.publish(legacyDir,a),first); assert(!fs.existsSync(legacy));
 const legacyLiveDir=path.join(root,'legacy-live'), legacyLive=path.join(legacyLiveDir,'.publish.lock'); fs.mkdirSync(legacyLiveDir);
 fs.writeFileSync(legacyLive,JSON.stringify(owner(process.pid,'e'))); fs.utimesSync(legacyLive,old,old);
 assert.throws(()=>P.publish(legacyLiveDir,a,{lockWaitMs:60}),/正在发布/); assert.strictEqual(JSON.parse(fs.readFileSync(legacyLive,'utf8')).token,'e'.repeat(32),'固定旧路径的活锁也不得被接管');
 // 持有者 PID 已退出 → 下一代原子创建并接管；清理旧代，最后释放自己的锁。
 fs.writeFileSync(owner1,JSON.stringify(owner(2147483646,'b')));
 assert.strictEqual(P.publish(lockDir,a),first);
 assert.deepStrictEqual(fs.readdirSync(lockDir).filter(f=>/^\.publish\.lock/.test(f)),[],'死锁接管后必须释放'); assert.strictEqual(P.load(lockDir).manifest.sha256,first);
 // —— 目录形态校验：目标目录出现无关条目即拒写，且不留下任何文件 ——
 const foreign=path.join(root,'foreign'); fs.mkdirSync(foreign); fs.writeFileSync(path.join(foreign,'README.md'),'x');
 assert.throws(()=>P.publish(foreign,a),/不是快照目录/); assert.deepStrictEqual(fs.readdirSync(foreign),['README.md']);
 // —— 残留清理：持锁后清掉已死写者的暂存目录、指针临时文件与陈旧锁残片 ——
 const c=P.build(mk('https://example.com/c'),[]), litter=path.join(root,'litter'); fs.mkdirSync(litter);
 for (const r of ['.publish-ab12cd','.publish.lock.stale.1.0123456789abcdef','.publish.lock.9']) { fs.mkdirSync(path.join(litter,r)); fs.writeFileSync(path.join(litter,r,'x'),'x'); }
 for (const f of ['.current.1.0123456789abcdef.tmp','current.2.0123456789abcdef.tmp']) fs.writeFileSync(path.join(litter,f),'x');
 assert.strictEqual(P.publish(litter,a),first);
 assert.deepStrictEqual(fs.readdirSync(litter).sort(),[first,'current.json','.publish.epoch'].sort(),'残留清空后只剩代目录、指针与代际记录');
 // —— 旧代回收：只删不被指针引用的代；指针一小时内换过不动；指针读不懂时什么都不删 ——
 const gc=path.join(root,'gc'), cSha=P.publish(gc,c); P.publish(gc,b); P.publish(gc,a);
 assert.deepStrictEqual(P.prune(gc),{removed:[],skipped:'pointer-recent'}); assert(fs.existsSync(path.join(gc,cSha)));
 const past=new Date(Date.now()-2*60*60*1000); fs.utimesSync(path.join(gc,'current.json'),past,past);
 assert.deepStrictEqual(P.prune(gc),{removed:[cSha]}); assert(!fs.existsSync(path.join(gc,cSha))); assert.strictEqual(P.load(gc).manifest.sha256,first);
 fs.writeFileSync(path.join(gc,'current.json'),'{bad');
 assert.deepStrictEqual(P.prune(gc),{removed:[],skipped:'pointer-invalid'}); assert(fs.existsSync(path.join(gc,second)),'指针读不懂时不得删任何代');
 // —— 回滚：指针切回上一代、当前代降为回退位；再调一次即回到回滚前 ——
 const rb=path.join(root,'rb'), ptr=()=>JSON.parse(fs.readFileSync(path.join(rb,'current.json'),'utf8'));
 P.publish(rb,a); P.publish(rb,b);
 assert.strictEqual(P.rollback(rb),first); assert.strictEqual(P.load(rb).manifest.sha256,first); assert.deepStrictEqual(ptr(),{v:1,current:first,previous:second});
 assert.strictEqual(P.rollback(rb),second); assert.deepStrictEqual(ptr(),{v:1,current:second,previous:first});
 fs.writeFileSync(path.join(rb,second,'radio-discovery.json'),'broken');
 assert.strictEqual(P.rollback(rb),first); assert.deepStrictEqual(ptr(),{v:1,current:first,previous:null},'损坏的当前代不留作回退位');
 const solo=path.join(root,'solo'); P.publish(solo,a); assert.throws(()=>P.rollback(solo),/没有可回滚的上一代/);
 // —— 路径安全：经符号链接/目录联接进入的目录，文件落在真实目录里 ——
 const real=path.join(root,'real'); fs.mkdirSync(real);
 fs.symlinkSync(real,path.join(root,'link'),'junction');
 assert.strictEqual(P.publish(path.join(root,'link'),a),first); assert(fs.existsSync(path.join(real,'current.json'))); assert.strictEqual(P.load(real).manifest.sha256,first);
 console.log('discovery-publish: generation/fallback, lock/epoch, residue, prune, rollback passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
