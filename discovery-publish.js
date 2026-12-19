'use strict';
// C3 独立快照发布。只写调用方指定目录，不参与四资产发布或 /api/sync。
// 写入纪律：目标目录只允许出现本发布器的产物（防误写仓库根或用户目录）；跨进程单写者锁；暂存目录、指针、
// 代目录逐级刷盘后再 rename，读者只会看到「已 rename 的整代」。仍不是可信发布入口：来源、许可与探活真实性由调用方负责。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Sidecar = require('./discovery-sidecar');
const SOURCE = Sidecar.SOURCE, LICENSE = Sidecar.LICENSE;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const HEX64 = /^[a-f0-9]{64}$/, LOCK = '.publish.lock', LOCK_GEN = /^\.publish\.lock\.(\d+)$/, EPOCH = '.publish.epoch';
const LOCK_WAIT_MS = 5000, LOCK_INIT_GRACE_MS = 1000, PRUNE_GRACE_MS = 60 * 60 * 1000;
// 持锁期间还在的暂存目录与指针临时文件必属已死写者。指针临时文件以点开头：静态服务的 dotfile 规则不会把它发出去。
const RESIDUE = /^\.publish-[A-Za-z0-9]{6}$|^\.publish\.lock\.stale\.\d+\.[a-f0-9]{16}$|^\.publish\.epoch\.\d+\.[a-f0-9]{16}\.tmp$|^\.?current\.\d+\.[a-f0-9]{16}\.tmp$/;
const OWN = f => HEX64.test(f) || f === 'current.json' || f === EPOCH || f === LOCK || LOCK_GEN.test(f) || RESIDUE.test(f);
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
function validOwner(o) {
  return !!o && o.v === 1 && Number.isInteger(o.pid) && o.pid > 0 && typeof o.token === 'string' &&
    /^[a-f0-9]{16,128}$/.test(o.token) && validIso(o.at);
}
function readOwner(lock) {
  try {
    let f = lock;
    if (fs.statSync(lock).isDirectory()) f = path.join(lock, 'owner.json');
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    return validOwner(o) ? o : null;
  } catch (_) { return null; }
}
function lockGens(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) { const m = LOCK_GEN.exec(f); if (m) out.push({seq:Number(m[1]), name:f, path:path.join(dir,f)}); }
  return out.sort((a,b) => a.seq - b.seq);
}
// 代目录被清空后再发布不能把序号降回 1：慢初始者可能仍握着旧路径。只有确认自己为唯一持有者的候选才能推进 epoch，
// 且只许 current<seq；失败者不写 epoch，避免并发失败者回退高水位。
function readEpoch(dir) {
  let s;
  try { s = fs.readFileSync(path.join(dir, EPOCH), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  let o; try { o = JSON.parse(s); } catch (_) { throw Error('发布锁代际记录损坏，拒绝发布'); }
  if (!o || o.v !== 1 || !Number.isSafeInteger(o.seq) || o.seq < 0) throw Error('发布锁代际记录无效，拒绝发布');
  return o.seq;
}
function writeEpoch(dir, seq) {
  if (readEpoch(dir) >= seq) return false;
  const p = path.join(dir, EPOCH), tmp = path.join(dir, '.publish.epoch.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
  try { fs.writeFileSync(tmp, JSON.stringify({v:1, seq}) + '\n'); syncFile(tmp); fs.renameSync(tmp, p); syncDir(dir); return readEpoch(dir) === seq; }
  finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}
function lockState(lock, now) {
  let st; try { st = fs.statSync(lock); } catch (_) { return null; }
  const owner = readOwner(lock);
  if (owner) return alive(owner.pid) ? {kind:'live', owner} : {kind:'stale', owner};
  // 目录建好但 owner 尚未原子落位：初始化中。只有超过宽限期仍残缺才可跳过，不能凭空文件立即接管。
  return now - st.mtimeMs < LOCK_INIT_GRACE_MS ? {kind:'init'} : {kind:'stale'};
}
function lockBusy(state) {
  if (state && state.kind === 'live' && state.owner && state.owner.pid) return Error('另一发布进程正在发布（pid ' + state.owner.pid + '），本次拒绝');
  return Error('另一发布进程正在发布（锁初始化中），本次拒绝');
}
// 跨进程单写者：单调递增的代目录。竞争者用 mkdir 原子抢占同一代，失败者只能观察；
// 接管旧锁只创建下一代，绝不 rename/删除对方目录。初始化宽限期后仍缺 owner 的旧代也可被越过，
// 但写入 owner 后必须确认自己是最新且唯一非 stale 的持有者、并成功推进 epoch，否则绝不进入临界区。
// 释放只删仍含本代 token 的目录。
function writeOwner(lock, token) {
  const tmp = path.join(lock, '.owner.' + process.pid + '.' + token + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify({v:1, pid:process.pid, at:new Date().toISOString(), token}), {flag:'wx'});
    syncFile(tmp); fs.renameSync(tmp, path.join(lock, 'owner.json')); syncDir(lock);
  } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}
function ownsCurrent(dir, seq, token) {
  const gens = lockGens(dir), top = gens[gens.length - 1], owner = top && readOwner(top.path);
  return !!(top && top.seq === seq && owner && owner.pid === process.pid && owner.token === token);
}
// 申领成功还必须同时满足：epoch 尚未达到本代、本代是最新一代，且所有其他代都不处于 live/init。
// 只复查 top/prev 会被低代复活或已释放高代的迟到申领者绕过；任何非 stale 的其他代都先让它退让。
function claimValid(dir, seq, token) {
  if (readEpoch(dir) >= seq || !ownsCurrent(dir, seq, token)) return false;
  for (const g of lockGens(dir)) {
    if (g.seq === seq) continue;
    const state = lockState(g.path, Date.now());
    if (state && state.kind !== 'stale') return false;
  }
  const legacy = lockState(path.join(dir, LOCK), Date.now());
  return !legacy || legacy.kind === 'stale';
}
function releaseOwned(lock) {
  try { const owner = readOwner(lock.path); if (owner && owner.token === lock.token) fs.rmSync(lock.path, {recursive:true, force:true}); } catch (_) {}
}
function discardOwned(lock) {
  try { const owner = readOwner(lock.path); if (!owner || owner.token === lock.token) fs.rmSync(lock.path, {recursive:true, force:true}); } catch (_) {}
}
function acquire(dir, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const gens = lockGens(dir), top = gens[gens.length - 1], now = Date.now(), epoch = readEpoch(dir);
    let blocked = null, legacy = null;
    try { legacy = lockState(path.join(dir, LOCK), now); } catch (_) {}
    if (legacy && legacy.kind !== 'stale') blocked = legacy;
    for (const g of gens) {
      const state = lockState(g.path, now);
      if (state && !blocked && state.kind !== 'stale') blocked = state;
    }
    if (!blocked) {
      const seq = Math.max(top ? top.seq : 0, epoch) + 1, lock = {seq, path:path.join(dir, LOCK + '.' + seq), token:crypto.randomBytes(16).toString('hex')};
      try { fs.mkdirSync(lock.path); }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (Date.now() >= deadline) throw lockBusy(lockState(lock.path, Date.now()));
        sleep(10); continue;
      }
      try {
        writeOwner(lock.path, lock.token);
        // 写入 owner 后扫描全部代：旧初始化者或迟到的低代不能恰在此时恢复并进入；
        // 先全部退让，只有唯一候选才允许推进 epoch，之后才可进入临界区。
        if (claimValid(dir, seq, lock.token)) {
          try { if (writeEpoch(dir, seq)) return lock; } catch (e) { releaseOwned(lock); throw e; }
        }
        releaseOwned(lock);
      } catch (e) {
        const exists = fs.existsSync(lock.path);
        discardOwned(lock);
        // 初始化超过宽限期被越过时，新持有者可能已清掉本代目录：只回到观察者位置，绝不继续写。
        if (e.code === 'ENOENT' && !exists) continue;
        throw e;
      }
      if (Date.now() >= deadline) throw Error('另一发布进程正在发布（锁初始化竞争），本次拒绝');
      sleep(10); continue;
    }
    if (Date.now() >= deadline) throw lockBusy(blocked);
    sleep(Math.min(25, Math.max(0, deadline - Date.now())));
  }
}
function cleanUnderLock(dir, lock) {
  for (const f of fs.readdirSync(dir)) if (RESIDUE.test(f)) fs.rmSync(path.join(dir,f), {recursive:true, force:true});
  for (const g of lockGens(dir)) {
    if (g.seq === lock.seq) continue;
    const state = lockState(g.path, Date.now());
    if (state && state.kind !== 'stale') continue; // live/init 都不动；活持有者或刚创建的竞争者只由其自身退让/释放
    fs.rmSync(g.path, {recursive:true, force:true});
  }
  const legacy = path.join(dir, LOCK), legacyState = fs.existsSync(legacy) ? lockState(legacy, Date.now()) : null;
  if (legacyState && legacyState.kind === 'stale') fs.rmSync(legacy, {recursive:true, force:true});
}
function withLock(dir, waitMs, fn) {
  fs.mkdirSync(dir, {recursive:true}); dir = fs.realpathSync(dir); // 之后只用解析后的真实路径
  const foreign = fs.readdirSync(dir).find(f => !OWN(f));
  if (foreign) throw Error('目标目录含无关条目 ' + foreign + '，不是快照目录，拒绝写入');
  const lock = acquire(dir, waitMs);
  try { // 持锁时仍在的残留必属已死写者，可安全清理
    cleanUnderLock(dir, lock);
    if (!ownsCurrent(dir, lock.seq, lock.token)) throw Error('发布锁已失效，本次拒绝');
    return fn();
  } finally { releaseOwned(lock); }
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
// 指针读不懂或引用全部不可读时不知道哪些代是恢复材料，保持全部代不动。
function prune(dir, opts) {
  return withLock(dir, opts && opts.lockWaitMs != null ? opts.lockWaitMs : LOCK_WAIT_MS, () => {
    const pointer = pointerOf(dir);
    const validPointer = pointer && pointer.v === 1 && typeof pointer.current === 'string' && HEX64.test(pointer.current) &&
      (pointer.previous == null || typeof pointer.previous === 'string' && HEX64.test(pointer.previous));
    if (!validPointer) return {removed: [], skipped: 'pointer-invalid'};
    if (Date.now() - fs.statSync(path.join(dir,'current.json')).mtimeMs < (opts && opts.graceMs != null ? opts.graceMs : PRUNE_GRACE_MS)) return {removed: [], skipped: 'pointer-recent'};
    if (!readSnapshot(dir,pointer.current) && !(pointer.previous != null && readSnapshot(dir,pointer.previous))) return {removed: [], skipped: 'snapshots-unreadable'};
    const keep = new Set(pointer.previous == null ? [pointer.current] : [pointer.current,pointer.previous]), removed = [];
    for (const f of fs.readdirSync(dir)) if (HEX64.test(f) && !keep.has(f) && fs.statSync(path.join(dir,f)).isDirectory()) { fs.rmSync(path.join(dir,f), {recursive:true, force:true}); removed.push(f); }
    return {removed};
  });
}
module.exports = {build,load,publish,rollback,prune,readSnapshot};
