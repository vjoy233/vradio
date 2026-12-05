'use strict';
// C3 独立快照发布。只写调用方指定目录，不参与四资产发布或 /api/sync。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Sidecar = require('./discovery-sidecar');
const SOURCE = Sidecar.SOURCE, LICENSE = Sidecar.LICENSE;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
let publishBusy = false;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function validIso(s) { return typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s; }
function clean(raw) {
  const items = Sidecar.normalize(raw);
  return items.length ? {v:1,source:SOURCE,license:LICENSE,commit:raw.commit,generatedAt:raw.generatedAt,items} : null;
}
function build(input, mainUrls) {
  if (!input || !/^[a-f0-9]{40}$/.test(input.commit) || !Array.isArray(input.items)) throw Error('候选或 commit 无效');
  const main = new Set(mainUrls || []), seen = new Set();
  const sorted = input.items.filter(x => x && typeof x.url === 'string').slice().sort((a,b) => a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
  const items = [];
  for (const x of sorted) {
    if (!x || !x.ok || x.code !== 'OK' || main.has(x.url) || seen.has(x.url)) continue;
    seen.add(x.url); items.push({name:x.name,url:x.url,genre:x.genre || '',upstream:SOURCE,commit:input.commit});
  }
  const raw = {v:1,source:SOURCE,license:LICENSE,commit:input.commit,generatedAt:input.generatedAt,items};
  if (!validIso(raw.generatedAt)) throw Error('生成时间无效');
  const out = clean(raw); if (!out) throw Error('无合格候选，不发布空快照');
  return out;
}
function inspectSnapshot(base, generation) {
  try {
    if (!/^[a-f0-9]{64}$/.test(generation)) return null;
    const manifest = JSON.parse(fs.readFileSync(path.join(base,'manifest.json'),'utf8'));
    const data = fs.readFileSync(path.join(base,'radio-discovery.json'));
    if (manifest.v !== 1 || manifest.sha256 !== generation || hash(data) !== generation || manifest.bytes !== data.length || data.length > Sidecar.MAX_BYTES) return null;
    const raw = JSON.parse(data.toString('utf8')), out = clean(raw);
    // 磁盘只接受归一化后的规范形态，防止调用方原始字段绕过 Web/Android 同口径校验。
    if (!out || JSON.stringify(out) + '\n' !== data.toString('utf8')) return null;
    return {manifest,raw:out};
  } catch (_) { return null; }
}
function readSnapshot(dir, generation) {
  return inspectSnapshot(path.join(dir, generation), generation);
}
function load(dir) {
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(dir,'current.json'),'utf8'));
    if (!pointer || pointer.v !== 1) return null;
    return readSnapshot(dir,pointer.current) || readSnapshot(dir,pointer.previous) || null;
  } catch (_) { return null; }
}
function publish(dir, raw) {
  if (publishBusy) throw Error('发布进行中');
  publishBusy = true;
  try {
    const out = clean(raw); if (!out) throw Error('sidecar 无效');
    const data = Buffer.from(JSON.stringify(out)+'\n'); if (data.length > Sidecar.MAX_BYTES) throw Error('sidecar 超限');
    const sha = hash(data), previous = load(dir); fs.mkdirSync(dir,{recursive:true});
    const base = path.join(dir,sha);
    // 先在同一目录内完成整代并做完整校验，再整体改名；hash 路径一旦出现便永不改写。
    // 单写者是调用方的跨进程约束，publishBusy 只防本进程重入。
    if (!fs.existsSync(base)) {
      const stage = fs.mkdtempSync(path.join(dir,'.publish-'));
      try {
        fs.writeFileSync(path.join(stage,'radio-discovery.json'), data, {flag:'wx'});
        fs.writeFileSync(path.join(stage,'manifest.json'), JSON.stringify({v:1,sha256:sha,bytes:data.length})+'\n', {flag:'wx'});
        if (!inspectSnapshot(stage,sha)) throw Error('暂存快照校验失败');
        fs.renameSync(stage,base);
      } finally { fs.rmSync(stage,{recursive:true,force:true}); }
    }
    // 历史半代无法证明从未被引用，因此绝不修补或替换。
    if (!readSnapshot(dir,sha)) throw Error('同名快照不完整或损坏');
    // 同代仅对客户端认可的指针 no-op；版本损坏时修复并尽可能保留有效旧代。
    let fallback = previous && previous.manifest.sha256 !== sha ? previous.manifest.sha256 : null;
    try {
      const pointer = JSON.parse(fs.readFileSync(path.join(dir,'current.json'),'utf8'));
      if (pointer && pointer.v === 1 && pointer.current === sha) return sha;
      if (!fallback && pointer && pointer.previous !== sha && readSnapshot(dir,pointer.previous)) fallback = pointer.previous;
    } catch (_) {}
    const tmp = path.join(dir,'current.'+process.pid+'.'+crypto.randomBytes(8).toString('hex')+'.tmp');
    try { fs.writeFileSync(tmp,JSON.stringify({v:1,current:sha,previous:fallback})+'\n'); fs.renameSync(tmp,path.join(dir,'current.json')); }
    finally { try { fs.unlinkSync(tmp); } catch (_) {} }
    return sha;
  } finally { publishBusy = false; }
}
module.exports = {build,load,publish,readSnapshot};