'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const E = require('../tools/c3-evidence');
const commit = 'a'.repeat(40), scriptCommit = 'b'.repeat(40);
function fixture() {
  const candidates = Array.from({length:250}, (_,i) => ({url:'https://example.test/'+i,category:'音乐'}));
  return {version:1,commit,scriptCommit,candidates,mainUrls:[],releaseCategories:['音乐'], rounds:['first','second'].map(window => ({window,commit,scriptCommit,results:candidates.map(c => ({url:c.url,code:'OK',latencyMs:6000}))}))};
}
let e = fixture(), r = E.evaluate(e);
assert.equal(r.structure,'VALID'); assert.equal(r.arithmetic,'PASS'); assert.equal(r.decision,'NO_GO');
assert.equal(r.metrics.merged.newOk,250); assert.equal(r.metrics.merged.bothRoundsNewOk,250); assert.equal(r.metrics.merged.p95,6000);
e.rounds[0].results[0].code='NETWORK'; r=E.evaluate(e); assert.equal(r.metrics.merged.network,1); assert.equal(r.metrics.merged.bothRoundsNewOk,249);
e=fixture(); e.approved=true; e.humanReview={verified:true}; assert.equal(E.evaluate(e).decision,'NO_GO');
e=fixture(); e.rounds[0].results.push(e.rounds[0].results[0]); assert.equal(E.evaluate(e).structure,'INVALID');
e=fixture(); e.rounds[0].results[0].code='UNKNOWN'; assert.equal(E.evaluate(e).structure,'INVALID');
e=fixture(); e.rounds[0].results[0].latencyMs=NaN; assert.equal(E.evaluate(e).structure,'INVALID');
e=fixture(); e.rounds[1].window='first'; assert.equal(E.evaluate(e).structure,'INVALID');
e=fixture(); e.rounds[0].results=e.rounds[0].results.slice(0,224); assert.equal(E.evaluate(e).arithmetic,'FAIL');
e=fixture(); e.rounds[0].results.forEach(x=>x.latencyMs=6001); assert.equal(E.evaluate(e).arithmetic,'FAIL');
e=fixture(); e.mainUrls=e.candidates.slice(0,26).map(x=>x.url); assert.equal(E.evaluate(e).arithmetic,'FAIL');
e=fixture(); e.rounds.forEach(a=>a.results.forEach((x,i)=>{if(i<26)x.code='SHORT_BODY';})); assert.equal(E.evaluate(e).arithmetic,'FAIL');
// 300 个候选可隔离重叠和 SHORT_BODY 的 10% 边界，新增 OK 仍 ≥250。
function larger() {
  const x=fixture();
  for(let i=250;i<300;i++) { const c={url:'https://example.test/'+i,category:'音乐'}; x.candidates.push(c); x.rounds.forEach(a=>a.results.push({url:c.url,code:'OK',latencyMs:6000})); }
  return x;
}
e=larger(); e.mainUrls=e.candidates.slice(0,30).map(x=>x.url); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.mainUrls.push(e.candidates[30].url); r=E.evaluate(e); assert.deepStrictEqual(r.failures,['主库精确 URL 重叠率 > 10%']);
e=larger(); e.rounds.forEach(a=>a.results.forEach((x,i)=>{if(i<30)x.code='SHORT_BODY';})); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.rounds.forEach(a=>a.results[30].code='SHORT_BODY'); r=E.evaluate(e); assert.deepStrictEqual(r.failures,['SHORT_BODY > 10%']);
e=fixture(); e.rounds[0].results=e.rounds[0].results.slice(0,225); assert.equal(E.evaluate(e).arithmetic,'PASS');
e=fixture(); e.rounds.forEach(a=>a.results[0].code='NETWORK'); r=E.evaluate(e); assert.deepStrictEqual(r.failures,['真正新增 OK < 250']);
// 单轮 65%（195/300）与合并 70%（420/600）精确边界。
e=larger(); e.rounds[0].results.forEach((x,i)=>{if(i>=195)x.code='NETWORK';}); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.rounds[0].results[194].code='NETWORK'; r=E.evaluate(e); assert.deepStrictEqual(r.failures,['第 1 轮存活率 < 65%']);
e=larger(); e.rounds[0].results.forEach((x,i)=>{if(i>=195)x.code='NETWORK';}); e.rounds[1].results.forEach((x,i)=>{if(i<75)x.code='NETWORK';}); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.rounds[1].results[75].code='NETWORK'; r=E.evaluate(e); assert.deepStrictEqual(r.failures,['合并存活率 < 70%']);
// 仅分类 60% 跌破，整体存活及新增数保持达标。
e=larger(); e.candidates.slice(0,20).forEach(x=>x.category='新闻'); e.releaseCategories.push('新闻'); e.rounds.forEach(a=>a.results.forEach((x,i)=>{if(i<8)x.code='NETWORK';})); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.rounds[0].results[8].code='NETWORK'; r=E.evaluate(e); assert.deepStrictEqual(r.failures,['新闻: 存活率 < 60%']);
// 600 个样本 nearest-rank 第 570 位：30 个超限仍通过，31 个超限失败。
e=larger(); e.rounds[1].results.slice(0,30).forEach(x=>x.latencyMs=6001); assert.equal(E.evaluate(e).metrics.merged.p95,6000); assert.equal(E.evaluate(e).arithmetic,'PASS');
e.rounds[1].results[30].latencyMs=6001; r=E.evaluate(e); assert.equal(r.metrics.merged.p95,6001); assert.deepStrictEqual(r.failures,['p95 > 6000ms 或无样本']);
// 隔离断言具体失败门，防止其他门失败掩盖回归。
e=fixture(); e.rounds[0].results=e.rounds[0].results.slice(0,224); assert(E.evaluate(e).failures.some(x=>x.includes('覆盖率')));
e=fixture(); e.rounds[0].results.forEach(x=>x.latencyMs=6001); assert(E.evaluate(e).failures.some(x=>x.includes('p95')));
e=fixture(); e.mainUrls=e.candidates.slice(0,26).map(x=>x.url); assert(E.evaluate(e).failures.some(x=>x.includes('重叠率')));
e=fixture(); e.rounds.forEach(a=>a.results.forEach((x,i)=>{if(i<26)x.code='SHORT_BODY';})); assert(E.evaluate(e).failures.some(x=>x.includes('SHORT_BODY')));
e=fixture(); e.rounds[0].results[0].code='EXCEPTION'; assert(E.evaluate(e).failures.some(x=>x.includes('程序异常')));
e=fixture(); e.rounds[0].results=[]; assert(E.evaluate(e).failures.some(x=>x.includes('覆盖率')));
// JSON 数组会被正则隐式转为字符串；即使各轮共享相同数组引用也必须拒绝。
for (const field of ['commit','scriptCommit']) {
  for (const value of [[field === 'commit' ? commit : scriptCommit], null, 123, {}, 'A'.repeat(40), 'a'.repeat(39)]) {
    e=fixture(); e[field]=value; e.rounds.forEach(round => { round[field]=value; });
    r=E.evaluate(e); assert.equal(r.structure,'INVALID', field + ': ' + JSON.stringify(value));
    assert.equal(r.arithmetic,'NOT_EVALUATED'); assert.equal(r.decision,'NO_GO');
  }
}
e=fixture(); e.rounds[0].scriptCommit=commit; assert.equal(E.evaluate(e).structure,'INVALID');
// RegExp.test 会将数组隐式转为字符串；commit 必须是 JSON 字符串。
['commit','scriptCommit'].forEach(key=>{
  const x=fixture(); x[key]=[x[key]]; x.rounds.forEach(round=>{round[key]=x[key];});
  const result=E.evaluate(x); assert.equal(result.structure,'INVALID'); assert.equal(result.arithmetic,'NOT_EVALUATED'); assert.equal(result.decision,'NO_GO');
});
e=fixture(); e.candidates[0].url='https://u:p@example.test/a'; assert.equal(E.evaluate(e).structure,'INVALID');
e=fixture(); e.mainUrls=null; assert.equal(E.evaluate(e).structure,'INVALID');
assert.equal(E.evaluate(null).decision,'NO_GO');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'c3-offline-test-'));
try {
  const f=path.join(dir,'evidence.json'); fs.writeFileSync(f,JSON.stringify(fixture())); const before=fs.readFileSync(f);
  let p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f],{encoding:'utf8'});
  assert.equal(p.status,0,p.stderr); r=JSON.parse(p.stdout); assert.equal(r.structure,'VALID'); assert.equal(r.arithmetic,'PASS'); assert.equal(r.decision,'NO_GO'); assert.deepStrictEqual(fs.readFileSync(f),before);
  p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js')],{encoding:'utf8'}); assert.equal(p.status,2); assert(p.stderr.includes('0 仅结构有效且算术通过，绝非发布许可')); assert(p.stderr.includes('decision 始终为 NO_GO'));
  p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f,path.join(dir,'out.json')],{encoding:'utf8'}); assert.equal(p.status,2); assert(!fs.existsSync(path.join(dir,'out.json')));
  p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),'https://example.test/x.json'],{encoding:'utf8'}); assert.equal(p.status,2);
  const bad=fixture(); bad.rounds[0].results=[]; fs.writeFileSync(f,JSON.stringify(bad)); p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f],{encoding:'utf8'}); assert.equal(p.status,1); r=JSON.parse(p.stdout); assert.equal(r.structure,'VALID'); assert.equal(r.arithmetic,'FAIL'); assert.equal(r.decision,'NO_GO');
  bad.version=0; fs.writeFileSync(f,JSON.stringify(bad)); p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f],{encoding:'utf8'}); assert.equal(p.status,1); r=JSON.parse(p.stdout); assert.equal(r.structure,'INVALID'); assert.equal(r.arithmetic,'NOT_EVALUATED'); assert.equal(r.decision,'NO_GO');
  const badSha=fixture(); badSha.commit=[commit]; badSha.rounds.forEach(x=>{x.commit=[commit];}); fs.writeFileSync(f,JSON.stringify(badSha));
  p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f],{encoding:'utf8'}); assert.equal(p.status,1); r=JSON.parse(p.stdout); assert.equal(r.structure,'INVALID'); assert.equal(r.arithmetic,'NOT_EVALUATED'); assert.equal(r.decision,'NO_GO');
  fs.writeFileSync(f,'{'); p=cp.spawnSync(process.execPath,[path.join(__dirname,'../tools/c3-evidence.js'),f],{encoding:'utf8'}); assert.equal(p.status,2);
} finally { fs.readdirSync(dir).forEach(name => fs.unlinkSync(path.join(dir,name))); fs.rmdirSync(dir); }
console.log('c3-evidence: offline arithmetic and CLI tests passed');
