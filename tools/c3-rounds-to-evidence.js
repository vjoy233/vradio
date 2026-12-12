#!/usr/bin/env node
'use strict';
// 把恰好两轮 C2 测量报告合成为 tools/c3-evidence.js 的输入。只读报告、映射与主库，只写 --out / --shortlist 指定的文件；
// 不联网、不探活、不发布，也不做放行判定。输入仍是自报数据：合成成功不证明测量真实发生，decision 恒为 NO_GO。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Sidecar = require('../discovery-sidecar');
const Evidence = require('./c3-evidence');
const { mainUrls } = require('./measure-recommended-radio');
const SHA = /^[a-f0-9]{40}$/, AGGREGATE = 'all-stations'; // 上游聚合清单覆盖全部台，不是流派
const MIN_PER_CATEGORY = 3; // 门禁：每个拟投放分类至少 3 台真人试听
const fail = s => { throw Error(s); };
const nameOf = c => (Array.isArray(c.names) && typeof c.names[0] === 'string' ? c.names[0] : '').trim();
const slugOf = c => { const s = (c && Array.isArray(c.slugs) ? c.slugs : []).filter(x => x !== AGGREGATE); return s.length === 1 ? s[0] : null; };

function convert(reports, map, mainText) {
  if (!Array.isArray(reports) || reports.length !== 2) fail('必须恰好提供两轮报告');
  reports.forEach((r, i) => {
    if (!r || typeof r !== 'object' || !SHA.test(r.commit || '')) fail('第 ' + (i + 1) + ' 轮不是有效报告或 commit 无效');
    // C3 之前的 C2 报告没有脚本身份，不能充当轮次证据。
    if (typeof r.scriptCommit !== 'string' || !SHA.test(r.scriptCommit)) fail('第 ' + (i + 1) + ' 轮缺 scriptCommit：C3 之前的 C2 报告不能作为轮次证据');
    if (typeof r.startedAt !== 'string' || !r.startedAt.trim() || !Array.isArray(r.candidates) || !r.candidates.length || !Array.isArray(r.results)) fail('第 ' + (i + 1) + ' 轮缺时间窗口、候选或结果');
  });
  const [a, b] = reports;
  if (a.commit !== b.commit) fail('两轮上游 commit 不同');
  if (a.scriptCommit !== b.scriptCommit) fail('两轮测量脚本 commit 不同');
  const byUrl = new Map(b.candidates.map(c => [c.url, c]));
  if (byUrl.size !== b.candidates.length || byUrl.size !== a.candidates.length) fail('两轮候选集不同');
  const res = reports.map((r, i) => { const m = new Map(); for (const x of r.results) { if (!x || !byUrl.has(x.url)) fail('第 ' + (i + 1) + ' 轮结果不属候选: ' + (x && x.url)); if (m.has(x.url)) fail('第 ' + (i + 1) + ' 轮结果重复: ' + x.url); m.set(x.url, x); } return m; });
  const main = mainUrls(mainText), mainSet = new Set(main), dropped = {}, categories = new Set(), candidates = [];
  const rounds = reports.map(r => ({ window: r.startedAt, commit: r.commit, scriptCommit: r.scriptCommit, results: [] }));
  for (const c of a.candidates) {
    const slug = slugOf(c), other = byUrl.get(c.url), overlap = mainSet.has(c.url);
    if (!other || slugOf(other) !== slug) fail('两轮候选集或流派不同: ' + c.url);
    if (!slug) fail('候选不属于任何流派或属于多个流派，需人工指定主分类: ' + c.url);
    if (!Object.prototype.hasOwnProperty.call(map, slug)) fail('映射缺少流派: ' + slug);
    // 重叠必须与测量时一致：传入的 radio.txt 不是测量所用的那份就拒绝，不悄悄换分母。
    if (c.exactOverlap !== overlap || other.exactOverlap !== overlap) fail('候选与主库的重叠同传入的 radio.txt 不一致，请使用测量时的主库: ' + c.url);
    const name = nameOf(c), genre = map[slug], rows = res.map(m => m.get(c.url));
    if (genre === null) { // 明确不投放：不进候选也不进分母；计数留给负责人复核，防止借剔除小类抬高存活率
      const d = dropped[slug] = dropped[slug] || { candidates: 0, ok: [0, 0] };
      d.candidates++; rows.forEach((x, i) => { if (x && x.result && x.result.code === 'OK') d.ok[i]++; });
      continue;
    }
    if (!Sidecar.normalize({ v: 1, source: Sidecar.SOURCE, license: Sidecar.LICENSE, commit: a.commit, generatedAt: '1970-01-01T00:00:00.000Z', items: [{ name, url: c.url, genre, upstream: Sidecar.SOURCE, commit: a.commit }] }).length) fail('候选不符合 sidecar 契约，须在测量前显式剔除: ' + c.url);
    candidates.push({ url: c.url, category: genre }); categories.add(genre);
    rows.forEach((x, i) => { // 没有结果 = 未测：不计成功或失败，留在覆盖分母
      if (!x) return;
      const row = x.exception ? { url: c.url, code: 'EXCEPTION', latencyMs: 0 } : { url: c.url, code: x.result && x.result.code, latencyMs: x.result && x.result.latencyMs };
      if (!Evidence.CODES.includes(row.code) || !Number.isFinite(row.latencyMs) || row.latencyMs < 0) fail('第 ' + (i + 1) + ' 轮结果无效: ' + c.url);
      rounds[i].results.push(row);
    });
  }
  return { evidence: { version: 1, commit: a.commit, scriptCommit: a.scriptCommit, candidates, mainUrls: main, releaseCategories: [...categories], rounds }, dropped };
}

function shortlist(evidence, reports, perCategory) {
  const names = new Map(reports[0].candidates.map(c => [c.url, nameOf(c)])), [ra, rb] = evidence.rounds.map(r => new Map(r.results.map(x => [x.url, x])));
  const esc = s => String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const table = rows => ['| # | 电台 | URL | 第一轮 ms | 第二轮 ms |', '|---|---|---|---|---|'].concat(rows.map((r, i) => `| ${i + 1} | ${esc(r.name)} | ${esc(r.url)} | ${r.latencyMs[0]} | ${r.latencyMs[1]} |`)).join('\n');
  const slow = r => Math.max(...r.latencyMs.map(x => x || 0)), bySlow = (p, q) => slow(p) - slow(q) || (p.url < q.url ? -1 : p.url > q.url ? 1 : 0);
  const out = ['# C3 试听初筛清单', '', `- 上游 commit：\`${evidence.commit}\`；测量脚本 commit：\`${evidence.scriptCommit}\``, `- 时间窗口：${evidence.rounds[0].window} 与 ${evidence.rounds[1].window}`,
    `- 规则：每个分类先列两轮均探活 OK 的候选，按两轮中较慢的延迟升序，每类至多 ${perCategory} 台；两轮均 OK 不足 ${MIN_PER_CATEGORY} 台的分类，另列仅一轮 OK 的候选。`, '',
    '探活 OK 只说明字节/协议门通过，不证明可听、内容匹配或版权/品牌无风险；真人试听是独立放行门（issue #138）。', ''];
  for (const cat of evidence.releaseCategories) {
    const both = [], once = [];
    for (const c of evidence.candidates.filter(x => x.category === cat)) {
      const x = ra.get(c.url), y = rb.get(c.url), latencyMs = [x ? x.latencyMs : null, y ? y.latencyMs : null], row = { url: c.url, name: names.get(c.url), latencyMs };
      if (x && y && x.code === 'OK' && y.code === 'OK') both.push(row); else if ((x && x.code === 'OK') || (y && y.code === 'OK')) once.push(row);
    }
    both.sort(bySlow); once.sort(bySlow);
    out.push(`## ${cat}（候选 ${evidence.candidates.filter(x => x.category === cat).length}，两轮均 OK ${both.length}）`, '', table(both.slice(0, perCategory)), '');
    if (both.length < MIN_PER_CATEGORY && once.length) out.push(`仅一轮 OK（两轮均 OK 不足 ${MIN_PER_CATEGORY} 台，是否补听由负责人决定）：`, '', table(once.slice(0, perCategory).map(r => Object.assign(r, { latencyMs: r.latencyMs.map(v => v === null ? '-' : v) }))), '');
  }
  return out.join('\n') + '\n';
}

const USAGE = '用法: node tools/c3-rounds-to-evidence.js --round <报告A.json> --round <报告B.json> --out <evidence.json> [--map 映射.json] [--radio radio.txt] [--shortlist 清单.md] [--per-category 6]';
function main(args) {
  const opt = { round: [], perCategory: 6 }, root = path.join(__dirname, '..');
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i], v = args[i + 1];
    if (k === '--round' && v) opt.round.push(v);
    else if (['--map', '--radio', '--out', '--shortlist'].includes(k) && v) opt[k.slice(2)] = v;
    else if (k === '--per-category' && /^[1-9]\d?$/.test(v || '')) opt.perCategory = Number(v);
    else return 2;
  }
  if (opt.round.length !== 2 || !opt.out) return 2;
  try {
    opt.map = opt.map || path.join(root, 'docs/c3-category-map.json'); opt.radio = opt.radio || path.join(root, 'radio.txt');
    if (opt.round.concat(opt.map, opt.radio).some(f => path.resolve(f) === path.resolve(opt.out))) fail('--out 不得覆盖轮次报告、映射或主库');
    const read = (f, enc) => enc ? fs.readFileSync(f, enc) : fs.readFileSync(f), sha = b => crypto.createHash('sha256').update(b).digest('hex');
    const map = JSON.parse(read(opt.map, 'utf8'));
    for (const [k, v] of Object.entries(map)) if (k[0] !== '_' && !(typeof v === 'string' && v.trim()) && v !== null) fail('映射值必须是非空字符串或 null（不投放）: ' + k);
    const reports = opt.round.map(f => JSON.parse(read(f, 'utf8')));
    const { evidence, dropped } = convert(reports, map, read(opt.radio, 'utf8'));
    const r = Evidence.evaluate(evidence), m = r.metrics || {};
    // 结构不过（如两轮时间窗口相同）说明合成或输入有问题：不落文件；算术 FAIL 属于测量结果，照常落档。
    if (r.structure !== 'VALID') fail('合成结果未通过证据结构检查：' + (r.errors || []).join('；'));
    fs.writeFileSync(opt.out, JSON.stringify(evidence, null, 2) + '\n');
    if (opt.shortlist) fs.writeFileSync(opt.shortlist, shortlist(evidence, reports, opt.perCategory));
    console.log(JSON.stringify({ out: path.resolve(opt.out), evidenceSha256: sha(read(opt.out)), structure: r.structure, arithmetic: r.arithmetic, decision: r.decision, errors: r.errors, failures: r.failures,
      rounds: (m.rounds || []).map(x => ({ tested: x.tested, ok: x.ok, coverage: x.coverage, survival: x.survival })),
      merged: m.merged && { tested: m.merged.tested, survival: m.merged.survival, newOk: m.merged.newOk, bothRoundsNewOk: m.merged.bothRoundsNewOk, overlapRate: m.merged.overlapRate, p95: m.merged.p95, shortBody: m.merged.shortBody, network: m.merged.network, exceptions: m.merged.exceptions },
      categories: (m.categories || []).map(x => ({ category: x.category, candidates: x.candidates, survival: x.survival })), dropped,
      sources: opt.round.map(f => ({ file: f, sha256: sha(read(f)) })).concat([{ file: opt.map, sha256: sha(read(opt.map)) }, { file: opt.radio, sha256: sha(read(opt.radio)) }]), shortlist: opt.shortlist || null }, null, 2));
    return 0;
  } catch (e) { console.error('无法合成证据：' + e.message); return 1; }
}
if (require.main === module) { const code = main(process.argv.slice(2)); if (code === 2) console.error(USAGE); process.exitCode = code; }
module.exports = { convert, shortlist, main };
