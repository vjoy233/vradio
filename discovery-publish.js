'use strict';
// C3 独立快照发布。只写调用方指定目录，不参与四资产发布或 /api/sync。
// 写入纪律：目标目录只允许出现本发布器的产物（防误写仓库根或用户目录）；跨进程单写者锁；暂存目录、指针、
// 代目录逐级刷盘后再 rename，读者只会看到「已 rename 的整代」。仍不是可信发布入口：来源、许可与探活真实性由调用方负责。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Sidecar = require('./discovery-sidecar');
const SOURCE = Sidecar.SOURCE, LICENSE = Sidecar.LICENSE;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const HEX64 = /^[a-f0-9]{64}$/, LOCK = '.publish.lock';
const LOCK_WAIT_MS = 5000, LOCK_STALE_MS = 10 * 60 * 1000, PRUNE_GRACE_MS = 60 * 60 * 1000;
// 持锁期间还在的暂存目录与指针临时文件必属已死写者。指针临时文件以点开头：静态服务的 dotfile 规则不会把它发出去。
const RESIDUE = /^\.publish-[A-Za-z0-9]{6}$|^\.publish\.lock\.stale\.\d+\.[a-f0-9]{16}$|^\.?current\.\d+\.[a-f0-9]{16}\.tmp$/;
const OWN = f => HEX64.test(f) || f === 'current.json' || f === LOCK || RESIDUE.test(f);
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
function pointerOf(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir,'current.json'),'utf8')); } catch (_) { return null; } }
// 文件级 fsync 失败则整次操作失败，不冒充持久；Windows 的 FlushFileBuffers 要求写权限打开，故用 r+。
// 目录级刷盘在 POSIX 需只读打开目录、Windows 不支持：一律尽力而为，失败不拦发布。
const flush = (p, flags) => { const fd = fs.openSync(p, flags); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
function syncFile(p) { flush(p, 'r+'); }
function syncDir(p) { try { flush(p, 'r'); } catch (_) {} }
const sleep = ms => { if (typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); else { const end = Date.now() + ms; while (Date.now() < end) {} } };
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
// 跨进程单写者：O_EXCL 建锁。持有者进程已退出、锁内容残缺或锁龄超限即视为陈旧；陈旧锁先原子改名再删，
// 两个进程同时清锁时只有一个改名成功，不会误删对方刚建的新锁。
function acquire(dir, waitMs) {
  const lock = path.join(dir, LOCK), deadline = Date.now() + waitMs;
  for (;;) {
    try { const fd = fs.openSync(lock, 'wx'); try { fs.writeSync(fd, JSON.stringify({pid:process.pid, at:new Date().toISOString()})); } finally { fs.closeSync(fd); } return lock; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null, age = NaN;
      try { holder = JSON.parse(fs.readFileSync(lock,'utf8')); age = Date.now() - fs.statSync(lock).mtimeMs; } catch (_) {}
      if (!(holder && Number.isInteger(holder.pid) && alive(holder.pid)) || age > LOCK_STALE_MS) {
        const stale = lock + '.stale.' + process.pid + '.' + crypto.randomBytes(8).toString('hex');
        try { fs.renameSync(lock, stale); fs.unlinkSync(stale); } catch (_) {}
        continue;
      }
      if (Date.now() >= deadline) throw Error('另一发布进程正在发布（pid ' + holder.pid + '），本次拒绝');
      sleep(Math.min(50, Math.max(0, deadline - Date.now())));
    }
  }
}
function withLock(dir, waitMs, fn) {
  fs.mkdirSync(dir, {recursive:true}); dir = fs.realpathSync(dir); // 之后只用解析后的真实路径
  const foreign = fs.readdirSync(dir).find(f => !OWN(f));
  if (foreign) throw Error('目标目录含无关条目 ' + foreign + '，不是快照目录，拒绝写入');
  const lock = acquire(dir, waitMs);
  try { // 持锁时仍在的残留必属已死写者，可安全清理
    for (const f of fs.readdirSync(dir)) if (RESIDUE.test(f)) fs.rmSync(path.join(dir,f), {recursive:true, force:true});
    return fn();
  } finally { try { fs.unlinkSync(lock); } catch (_) {} }
}
function commitPointer(dir, current, previous) {
  const tmp = path.join(dir,'.current.'+process.pid+'.'+crypto.randomBytes(8).toString('hex')+'.tmp');
  try { fs.writeFileSync(tmp, JSON.stringify({v:1,current,previous})+'\n'); syncFile(tmp); fs.renameSync(tmp, path.join(dir,'current.json')); syncDir(dir); }
  finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}
function publish(dir, raw, opts) {
  if (publishBusy) throw Error('发布进行中');
  publishBusy = true;
  try {
    const out = clean(raw); if (!out) throw Error('sidecar 无效');
    const data = Buffer.from(JSON.stringify(out)+'\n'); if (data.length > Sidecar.MAX_BYTES) throw Error('sidecar 超限');
    const sha = hash(data);
    return withLock(dir, opts && opts.lockWaitMs != null ? opts.lockWaitMs : LOCK_WAIT_MS, () => {
      const previous = load(dir), base = path.join(dir,sha);
      // 先在同一目录内完成整代并做完整校验，再整体改名；hash 路径一旦出现便永不改写。
      if (!fs.existsSync(base)) {
        const stage = fs.mkdtempSync(path.join(dir,'.publish-'));
        try {
          fs.writeFileSync(path.join(stage,'radio-discovery.json'), data, {flag:'wx'}); syncFile(path.join(stage,'radio-discovery.json'));
          fs.writeFileSync(path.join(stage,'manifest.json'), JSON.stringify({v:1,sha256:sha,bytes:data.length})+'\n', {flag:'wx'}); syncFile(path.join(stage,'manifest.json'));
          if (!inspectSnapshot(stage,sha)) throw Error('暂存快照校验失败');
          syncDir(stage); fs.renameSync(stage,base); syncDir(dir);
        } finally { fs.rmSync(stage,{recursive:true,force:true}); }
      }
      // 历史半代无法证明从未被引用，因此绝不修补或替换。
      if (!readSnapshot(dir,sha)) throw Error('同名快照不完整或损坏');
      // 同代仅对客户端认可的指针 no-op；版本损坏时修复并尽可能保留有效旧代。
      let fallback = previous && previous.manifest.sha256 !== sha ? previous.manifest.sha256 : null;
      const pointer = pointerOf(dir);
      if (pointer && pointer.v === 1 && pointer.current === sha) return sha;
      if (!fallback && pointer && pointer.previous !== sha && readSnapshot(dir,pointer.previous)) fallback = pointer.previous;
      commitPointer(dir, sha, fallback);
      return sha;
    });
  } finally { publishBusy = false; }
}
// 回滚：指针切回上一代，当前代原样降为回退位（字节不动，损坏则丢弃）。再调一次即回到回滚前。
function rollback(dir, opts) {
  return withLock(dir, opts && opts.lockWaitMs != null ? opts.lockWaitMs : LOCK_WAIT_MS, () => {
    const pointer = pointerOf(dir), prev = pointer && pointer.v === 1 && typeof pointer.previous === 'string' && readSnapshot(dir,pointer.previous);
    if (!prev || pointer.current === prev.manifest.sha256) throw Error('没有可回滚的上一代');
    commitPointer(dir, prev.manifest.sha256, readSnapshot(dir,pointer.current) ? pointer.current : null);
    return prev.manifest.sha256;
  });
}
// 回收不再被指针引用的旧代。必须显式调用；指针换过的一小时内不动，给仍持旧指针的读者留余量。
// 指针读不懂时不知道哪些代仍被引用，什么都不删。
function prune(dir, opts) {
  return withLock(dir, opts && opts.lockWaitMs != null ? opts.lockWaitMs : LOCK_WAIT_MS, () => {
    const pointer = pointerOf(dir);
    if (!pointer || pointer.v !== 1 || typeof pointer.current !== 'string') return {removed: [], skipped: 'pointer-invalid'};
    if (Date.now() - fs.statSync(path.join(dir,'current.json')).mtimeMs < (opts && opts.graceMs != null ? opts.graceMs : PRUNE_GRACE_MS)) return {removed: [], skipped: 'pointer-recent'};
    const keep = new Set([pointer.current, pointer.previous]), removed = [];
    for (const f of fs.readdirSync(dir)) if (HEX64.test(f) && !keep.has(f) && fs.statSync(path.join(dir,f)).isDirectory()) { fs.rmSync(path.join(dir,f), {recursive:true, force:true}); removed.push(f); }
    return {removed};
  });
}
module.exports = {build,load,publish,rollback,prune,readSnapshot};
