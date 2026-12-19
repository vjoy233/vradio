#!/usr/bin/env node
'use strict';
// 把测量报告合成 tools/c3-evidence.js 的输入。只读报告、映射与主库，只写 --out / --shortlist 指定的文件；
// 不联网、不探活、不发布，也不做放行判定。输入仍是自报数据：合成成功不证明测量真实发生，decision 恒为 NO_GO。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Sidecar = require('../discovery-sidecar');
const Evidence = require('./c3-evidence');
const { mainUrls } = require('./measure-recommended-radio');
const SHA = /^[a-f0-9]{40}$/, AGGREGATE = 'all-stations'; // 上游聚合清单覆盖全部台，不是流派
const MIN_PER_CATEGORY = 3; // 门禁：每个拟投放分类至少 3 台真人试听
const GAP_MS = 48 * 60 * 60 * 1000; // 两轮预登记最小间隔
const fail = s => { throw Error(s); };
const nameOf = c => (Array.isArray(c.names) && typeof c.names[0] === 'string' ? c.names[0] : '').trim();
const slugOf = c => { const s = (c && Array.isArray(c.slugs) ? c.slugs : []).filter(x => x !== AGGREGATE); return s.length === 1 ? s[0] : null; };
// 只认带时区的完整 ISO 日期时间；顺带拒绝 2 月 30 日等会被 Date.parse 自动进位的假日期。
function isoMs(s) {
  if (typeof s !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(s);
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +m[6];
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0), days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > days[mo - 1] || h > 23 || mi > 59 || se > 59) return NaN;
  if (m[9] && (+m[10] > 23 || +m[11] > 59)) return NaN;
  const t = Date.parse(s); return Number.isFinite(t) ? t : NaN;
}
// 只用于比较完整探测参数；键顺序不同但值相同仍算一致。
const canonical = v => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : v && typeof v === 'object'
  ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v);

// want = 2：两轮合成证据；want = 1：单轮初筛，只用于出试听清单，不构成轮次证据。
function assemble(reports, map, mainText, want) {
  if (!Array.isArray(reports) || reports.length !== want) fail(want === 2 ? '必须恰好提供两轮报告' : '单轮初筛必须恰好提供一轮报告');
  reports.forEach((r, i) => {
    if (!r || typeof r !== 'object' || !SHA.test(r.commit || '')) fail('第 ' + (i + 1) + ' 轮不是有效报告或 commit 无效');
    // 脚本身份 = 脚本与探活引擎各自的 git blob SHA；没有的旧报告不能充当轮次证据。
    if (typeof r.scriptCommit !== 'string' || !SHA.test(r.scriptCommit) || typeof r.engineBlob !== 'string' || !SHA.test(r.engineBlob)) fail('第 ' + (i + 1) + ' 轮缺 scriptCommit / engineBlob：旧版测量脚本的报告不能作为轮次证据');
    if (typeof r.startedAt !== 'string' || !r.startedAt.trim() || !Array.isArray(r.candidates) || !r.candidates.length || !Array.isArray(r.results)) fail('第 ' + (i + 1) + ' 轮缺时间窗口、候选或结果');
    if (!Number.isFinite(isoMs(r.startedAt))) fail('第 ' + (i + 1) + ' 轮 startedAt 不是合法 ISO 时间');
    if (!r.probeSettings || typeof r.probeSettings !== 'object' || Array.isArray(r.probeSettings)) fail('第 ' + (i + 1) + ' 轮缺 probeSettings');
  });
  const [a, b] = reports;
  if (b && a.commit !== b.commit) fail('两轮上游 commit 不同');
  if (b && (a.scriptCommit !== b.scriptCommit || a.engineBlob !== b.engineBlob)) fail('两轮测量脚本 commit 不同');
  if (b && isoMs(b.startedAt) - isoMs(a.startedAt) < GAP_MS) fail('两轮 startedAt 须至少间隔 48 小时且第二轮晚于第一轮');
  if (b && canonical(a.probeSettings) !== canonical(b.probeSettings)) fail('两轮 probeSettings 不同');
  const urls = new Set(a.candidates.map(c => c.url)), others = reports.slice(1).map(r => new Map(r.candidates.map(c => [c.url, c])));
  if (urls.size !== a.candidates.length || others.some(m => m.size !== urls.size)) fail('两轮候选集不同');
  const res = reports.map((r, i) => { const m = new Map(); for (const x of r.results) { if (!x || !urls.has(x.url)) fail('第 ' + (i + 1) + ' 轮结果不属候选: ' + (x && x.url)); if (m.has(x.url)) fail('第 ' + (i + 1) + ' 轮结果重复: ' + x.url); m.set(x.url, x); } return m; });
  // 证据边界做精确 URL 去重并保留首次顺序；候选重叠仍按同一集合判断，真实主库有重复行。
  const main = [...new Set(mainUrls(mainText))], mainSet = new Set(main), dropped = {}, categories = new Set(), candidates = [];
  const rounds = reports.map(r => ({ window: r.startedAt, commit: r.commit, scriptCommit: r.scriptCommit, results: [] }));
  for (const c of a.candidates) {
    const slug = slugOf(c), overlap = mainSet.has(c.url);
    // 重叠必须与测量时一致：传入的 radio.txt 不是测量所用的那份就拒绝，不悄悄换分母。
    for (const m of others) { const other = m.get(c.url); if (!other || slugOf(other) !== slug) fail('两轮候选集或流派不同: ' + c.url); if (other.exactOverlap !== overlap) fail('候选与主库的重叠同传入的 radio.txt 不一致，请使用测量时的主库: ' + c.url); }
    if (!slug) fail('候选不属于任何流派或属于多个流派，需人工指定主分类: ' + c.url);
    if (!Object.prototype.hasOwnProperty.call(map, slug)) fail('映射缺少流派: ' + slug);
    if (c.exactOverlap !== overlap) fail('候选与主库的重叠同传入的 radio.txt 不一致，请使用测量时的主库: ' + c.url);
    const name = nameOf(c), genre = map[slug], rows = res.map(m => m.get(c.url));
    if (genre === null) { // 明确不投放：不进候选也不进分母；计数留给负责人复核，防止借剔除小类抬高存活率
      const d = dropped[slug] = dropped[slug] || { candidates: 0, ok: reports.map(() => 0) };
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
const convert = (reports, map, mainText) => assemble(reports, map, mainText, 2);

function shortlist(evidence, reports, perCategory) {
  const single = evidence.rounds.length === 1, names = new Map(reports[0].candidates.map(c => [c.url, nameOf(c)])), maps = evidence.rounds.map(r => new Map(r.results.map(x => [x.url, x])));
  const esc = s => String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const table = rows => (single ? ['| # | 电台 | URL | 延迟 ms |', '|---|---|---|---|'] : ['| # | 电台 | URL | 第一轮 ms | 第二轮 ms |', '|---|---|---|---|---|'])
    .concat(rows.map((r, i) => `| ${i + 1} | ${esc(r.name)} | ${esc(r.url)} | ${r.latencyMs.slice(0, single ? 1 : 2).join(' | ')} |`)).join('\n');
  const slow = r => Math.max(...r.latencyMs.map(x => x || 0)), bySlow = (p, q) => slow(p) - slow(q) || (p.url < q.url ? -1 : p.url > q.url ? 1 : 0);
  const out = ['# C3 试听初筛清单', '', `- 上游 commit：\`${evidence.commit}\`；测量脚本 \`scriptCommit\`：\`${evidence.scriptCommit}\`（脚本文件的 git blob SHA）`, `- 时间窗口：${evidence.rounds.map(r => r.window).join(' 与 ')}`,
    single
      ? `- 规则：单轮初筛，目前只有一轮结果。每个分类列出该轮探活 OK 的候选，按延迟升序，每类至多 ${perCategory} 台；第二轮完成后以两轮均 OK 的清单为准。`
      : `- 规则：每个分类先列两轮均探活 OK 的候选，按两轮中较慢的延迟升序，每类至多 ${perCategory} 台；两轮均 OK 不足 ${MIN_PER_CATEGORY} 台的分类，另列仅一轮 OK 的候选。`, '',
    '探活 OK 只说明字节/协议门通过，不证明可听、内容匹配或版权/品牌无风险；真人试听是独立放行门（issue #138）。', ''];
  for (const cat of evidence.releaseCategories) {
    const both = [], once = [], all = evidence.candidates.filter(x => x.category === cat);
    for (const c of all) {
      const hits = maps.map(m => m.get(c.url)), row = { url: c.url, name: names.get(c.url), latencyMs: hits.map(x => x ? x.latencyMs : null) }, okRounds = hits.filter(x => x && x.code === 'OK').length;
      if (okRounds === maps.length) both.push(row); else if (okRounds) once.push(row);
    }
    both.sort(bySlow); once.sort(bySlow);
    out.push(`## ${cat}（候选 ${all.length}，${single ? '本轮' : '两轮均'} OK ${both.length}）`, '', table(both.slice(0, perCategory)), '');
    if (!single && both.length < MIN_PER_CATEGORY && once.length) out.push(`仅一轮 OK（两轮均 OK 不足 ${MIN_PER_CATEGORY} 台，是否补听由负责人决定）：`, '', table(once.slice(0, perCategory).map(r => Object.assign(r, { latencyMs: r.latencyMs.map(v => v === null ? '-' : v) }))), '');
  }
  return out.join('\n') + '\n';
}

const USAGE = '用法（两轮合成）: node tools/c3-rounds-to-evidence.js --round <报告A.json> --round <报告B.json> --out <evidence.json> [--shortlist 清单.md] [--map 映射.json] [--radio radio.txt] [--per-category 6]\n'
  + '用法（单轮初筛，只出清单）: node tools/c3-rounds-to-evidence.js --round <报告.json> --shortlist <清单.md> [--map 映射.json] [--radio radio.txt] [--per-category 6]';
function main(args) {
  const opt = { round: [], perCategory: 6 }, root = path.join(__dirname, '..');
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i], v = args[i + 1];
    if (k === '--round' && v) opt.round.push(v);
    else if (['--map', '--radio', '--out', '--shortlist'].includes(k) && v) opt[k.slice(2)] = v;
    else if (k === '--per-category' && /^[1-9]\d?$/.test(v || '')) opt.perCategory = Number(v);
    else return 2;
  }
  const single = opt.round.length === 1; // 单轮只能出清单：没有 --out 可写，也不许冒充两轮证据
  if (!(single ? opt.shortlist && !opt.out : opt.round.length === 2 && opt.out)) return 2;
  try {
    opt.map = opt.map || path.join(root, 'docs/c3-category-map.json'); opt.radio = opt.radio || path.join(root, 'radio.txt');
    if (opt.round.concat(opt.map, opt.radio).some(f => path.resolve(f) === path.resolve(opt.shortlist || ''))) fail('--shortlist 不得覆盖轮次报告、映射或主库');
    if (opt.out && opt.round.concat(opt.map, opt.radio, opt.shortlist || '').some(f => f && path.resolve(f) === path.resolve(opt.out))) fail('--out 不得覆盖轮次报告、映射、主库或清单');
    const read = (f, enc) => enc ? fs.readFileSync(f, enc) : fs.readFileSync(f), sha = b => crypto.createHash('sha256').update(b).digest('hex');
    const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); }; // 只在全部校验通过后才落盘
    const map = JSON.parse(read(opt.map, 'utf8'));
    for (const [k, v] of Object.entries(map)) if (k[0] !== '_' && !(typeof v === 'string' && v.trim()) && v !== null) fail('映射值必须是非空字符串或 null（不投放）: ' + k);
    const reports = opt.round.map(f => JSON.parse(read(f, 'utf8')));
    const { evidence, dropped } = assemble(reports, map, read(opt.radio, 'utf8'), opt.round.length);
    const sources = opt.round.map(f => ({ file: f, sha256: sha(read(f)) })).concat([{ file: opt.map, sha256: sha(read(opt.map)) }, { file: opt.radio, sha256: sha(read(opt.radio)) }]);
    if (single) {
      write(opt.shortlist, shortlist(evidence, reports, opt.perCategory));
      console.log(JSON.stringify({ mode: 'single-round-shortlist', decision: 'NO_GO', note: '单轮初筛只用于安排试听，不构成轮次证据', dropped, sources, shortlist: opt.shortlist }, null, 2));
      return 0;
    }
    const r = Evidence.evaluate(evidence), m = r.metrics || {};
    // 结构不过（如两轮时间窗口相同）说明合成或输入有问题：不落文件；算术 FAIL 属于测量结果，照常落档。
    if (r.structure !== 'VALID') fail('合成结果未通过证据结构检查：' + (r.errors || []).join('；'));
    write(opt.out, JSON.stringify(evidence, null, 2) + '\n');
    if (opt.shortlist) write(opt.shortlist, shortlist(evidence, reports, opt.perCategory));
    console.log(JSON.stringify({ out: path.resolve(opt.out), evidenceSha256: sha(read(opt.out)), structure: r.structure, arithmetic: r.arithmetic, decision: r.decision, errors: r.errors, failures: r.failures,
      rounds: (m.rounds || []).map(x => ({ tested: x.tested, ok: x.ok, coverage: x.coverage, survival: x.survival })),
      merged: m.merged && { tested: m.merged.tested, survival: m.merged.survival, newOk: m.merged.newOk, bothRoundsNewOk: m.merged.bothRoundsNewOk, overlapRate: m.merged.overlapRate, p95: m.merged.p95, shortBody: m.merged.shortBody, network: m.merged.network, exceptions: m.merged.exceptions },
      categories: (m.categories || []).map(x => ({ category: x.category, candidates: x.candidates, survival: x.survival })), dropped, sources, shortlist: opt.shortlist || null }, null, 2));
    return 0;
  } catch (e) { console.error('无法合成证据：' + e.message); return 1; }
}
if (require.main === module) { const code = main(process.argv.slice(2)); if (code === 2) console.error(USAGE); process.exitCode = code; }
module.exports = { assemble, convert, shortlist, main };
