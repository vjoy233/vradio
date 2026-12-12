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
 assert(!fs.existsSync(manyDir),'超过 300 条不得创建目标目录'); console.log('discovery-publish: generation/fallback passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
