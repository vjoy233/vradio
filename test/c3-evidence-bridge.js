'use strict';
// 两轮报告合成证据：只验证合成与拒绝路径；fixture 全为内存合成数据，不联网、不探活。
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const B = require('../tools/c3-rounds-to-evidence'), E = require('../tools/c3-evidence');
const commit = 'a'.repeat(40), script = 'b'.repeat(40), engine = 'e'.repeat(40);
const MAIN = '华语音乐,#genre#\n甲,http://main.test/a\n乙,http://main.test/b\n';
const DUP_MAIN = '华语音乐,#genre#\n甲,http://main.test/a\n甲重复,http://main.test/a\n乙,http://main.test/b\n乙重复,http://main.test/b\n';
const MAP = { _note: '说明键不是流派', jazz: '爵士', rock: '摇滚', tiny: '小类', talk: null };
const T1 = '2026-12-12T02:00:00.000Z', T2 = '2026-12-14T12:00:00.000Z', WIN = { A: T1, B: T2, C: '2026-12-16T12:00:00.000Z' };
const cand = (id, slug, extra) => Object.assign({ url: 'https://c.test/' + id, names: ['台 ' + id], slugs: [slug, 'all-stations'], logo: false, exactOverlap: false }, extra || {});
const allOk = candidates => Object.fromEntries(candidates.map(c => [c.url, 'OK']));
// codes：URL → 诊断 code；缺省即未测，不产生结果行
function round(window, candidates, codes, opt) {
  const results = [];
  for (const c of candidates) { const code = codes[c.url]; if (code === undefined) continue; results.push(code === 'EXCEPTION' ? Object.assign({}, c, { exception: 'boom' }) : Object.assign({}, c, { result: { ok: code === 'OK', code, why: '', latencyMs: opt && opt.latency ? opt.latency(c.url) : 100 } })); }
  const r = { commit, scriptCommit: script, engineBlob: engine, probeSettings: { limit: 5000, seconds: 1200, concurrency: 4 }, startedAt: WIN[window] || window, candidates, results };
  if (opt) { // 覆盖值允许显式 undefined，用于缺字段拒绝路径
    for (const k of ['commit', 'scriptCommit', 'engineBlob', 'startedAt', 'probeSettings']) if (k in opt) r[k] = opt[k];
  }
  return r;
}
const refusal = (reports, pattern) => assert.throws(() => B.convert(reports, MAP, MAIN), pattern);
const jazz = Array.from({ length: 250 }, (_, i) => cand('j' + i, 'jazz')), rock = Array.from({ length: 20 }, (_, i) => cand('r' + i, 'rock')), set = jazz.concat(rock);

// 250 + 20 个候选两轮全 OK：结构与算术通过，decision 仍是 NO_GO。
let out = B.convert([round('2026-12-12T02:00:00.000Z', set, allOk(set)), round('2026-12-14T12:00:00.000Z', set, allOk(set))], MAP, MAIN), ev = out.evidence, r = E.evaluate(ev);
assert.strictEqual(ev.version, 1); assert.strictEqual(ev.commit, commit); assert.strictEqual(ev.scriptCommit, script); assert.deepStrictEqual(ev.mainUrls, ['http://main.test/a', 'http://main.test/b']);
assert.strictEqual(ev.candidates.length, 270); assert.deepStrictEqual(ev.releaseCategories.sort(), ['摇滚', '爵士']); assert.deepStrictEqual(out.dropped, {});
assert.deepStrictEqual(ev.candidates[0], { url: 'https://c.test/j0', category: '爵士' }); // all-stations 聚合清单不计为流派
assert.deepStrictEqual(ev.rounds.map(x => x.window), ['2026-12-12T02:00:00.000Z', '2026-12-14T12:00:00.000Z']); assert(ev.rounds.every(x => x.commit === commit && x.scriptCommit === script && x.results.length === 270));
assert.deepStrictEqual(ev.rounds[0].results[0], { url: 'https://c.test/j0', code: 'OK', latencyMs: 100 });
assert.strictEqual(r.structure, 'VALID'); assert.strictEqual(r.arithmetic, 'PASS'); assert.strictEqual(r.decision, 'NO_GO'); assert.strictEqual(r.metrics.merged.newOk, 270);

// 未测留在覆盖分母；主库台按 exactOverlap 计入重叠、不算新增。
const inMain = cand('m1', 'jazz', { url: 'http://main.test/a', exactOverlap: true }), withMain = set.concat(inMain);
out = B.convert([round('A', withMain, Object.assign(allOk(withMain), { 'https://c.test/j0': undefined })), round('B', withMain, allOk(withMain))], MAP, MAIN); r = E.evaluate(out.evidence);
assert.strictEqual(out.evidence.candidates.length, 271); assert.deepStrictEqual(r.metrics.rounds.map(x => x.tested), [270, 271]);
assert.strictEqual(r.metrics.merged.overlap, 1); assert.strictEqual(r.metrics.merged.newOk, 270); assert.strictEqual(r.arithmetic, 'PASS');
// 真实主库有重复行：证据边界精确去重并保留首次顺序；重叠与新增算术不变。
const clean = r.metrics.merged;
out = B.convert([round('A', withMain, Object.assign(allOk(withMain), { 'https://c.test/j0': undefined })), round('B', withMain, allOk(withMain))], MAP, DUP_MAIN); r = E.evaluate(out.evidence);
assert.deepStrictEqual(out.evidence.mainUrls, ['http://main.test/a', 'http://main.test/b']);
assert.strictEqual(new Set(out.evidence.mainUrls).size, out.evidence.mainUrls.length);
assert.strictEqual(r.metrics.merged.overlap, clean.overlap); assert.strictEqual(r.metrics.merged.newOk, clean.newOk);
assert.strictEqual(r.structure, 'VALID'); assert.strictEqual(r.arithmetic, 'PASS');

// 映射为 null = 明确不投放：不进候选也不进分母，计数留档供复核。
const talk = Array.from({ length: 5 }, (_, i) => cand('t' + i, 'talk')), withTalk = jazz.concat(talk);
out = B.convert([round('A', withTalk, allOk(withTalk)), round('B', withTalk, Object.assign(allOk(withTalk), { 'https://c.test/t2': 'NETWORK' }))], MAP, MAIN);
assert(!out.evidence.candidates.some(c => c.url.includes('/t'))); assert.deepStrictEqual(out.dropped, { talk: { candidates: 5, ok: [5, 4] } }); assert(out.evidence.rounds.every(x => x.results.length === 250));

// 程序异常映射为 EXCEPTION、延迟记 0；出现即算术失败。
out = B.convert([round('A', set, Object.assign(allOk(set), { 'https://c.test/j2': 'EXCEPTION' })), round('B', set, allOk(set))], MAP, MAIN);
assert.deepStrictEqual(out.evidence.rounds[0].results.find(x => x.url === 'https://c.test/j2'), { url: 'https://c.test/j2', code: 'EXCEPTION', latencyMs: 0 });
assert(E.evaluate(out.evidence).failures.includes('存在程序异常'));

// 拒绝路径：任何一处不自洽都整体拒绝，不悄悄降级。
refusal([round('A', set, allOk(set))], /必须恰好提供两轮报告/);
refusal([round('A', set, allOk(set)), round('B', set, allOk(set)), round('C', set, allOk(set))], /必须恰好提供两轮报告/);
refusal([round('A', set, allOk(set), { commit: 'c'.repeat(40) }), round('B', set, allOk(set))], /上游 commit 不同/);
refusal([round('A', set, allOk(set), { scriptCommit: 'd'.repeat(40) }), round('B', set, allOk(set))], /脚本 commit 不同/);
refusal([Object.assign(round('A', set, allOk(set)), { scriptCommit: undefined }), round('B', set, allOk(set))], /旧版测量脚本/); // C3 之前的 C2 报告不能充当轮次证据
refusal([Object.assign(round('A', set, allOk(set)), { engineBlob: undefined }), round('B', set, allOk(set))], /engineBlob/); // 首次试跑的旧口径报告同样拒收
refusal([round('A', set, allOk(set), { engineBlob: 'f'.repeat(40) }), round('B', set, allOk(set))], /脚本 commit 不同/); // 探活引擎变了也算换了脚本
// 时间与探测参数是预登记的一部分：非 ISO、假日期、间隔不足、倒序、缺参数或参数变了都拒绝。
refusal([round('2026-12-12 02:00:00', set, allOk(set)), round('B', set, allOk(set))], /不是合法 ISO 时间/);
refusal([round('2026-02-30T02:00:00.000Z', set, allOk(set)), round('B', set, allOk(set))], /不是合法 ISO 时间/);
refusal([round('A', set, allOk(set)), round('2026-12-14T01:59:59.999Z', set, allOk(set))], /至少间隔 48 小时/);
refusal([round('B', set, allOk(set)), round('A', set, allOk(set))], /至少间隔 48 小时/);
out = B.convert([round('A', set, allOk(set)), round('2026-12-14T02:00:00.000Z', set, allOk(set))], MAP, MAIN); // 恰好 48 小时可接受
assert.strictEqual(E.evaluate(out.evidence).structure, 'VALID');
const noProbe = round('A', set, allOk(set)); delete noProbe.probeSettings;
refusal([noProbe, round('B', set, allOk(set))], /缺 probeSettings/);
assert.throws(() => B.assemble([noProbe], MAP, MAIN, 1), /缺 probeSettings/);
refusal([round('A', set, allOk(set)), round('B', set, allOk(set), { probeSettings: { limit: 5000, seconds: 1201, concurrency: 4 } })], /probeSettings 不同/);
const pA = round('A', set, allOk(set)), pB = round('B', set, allOk(set)); pA.probeSettings = { limit: 5000, seconds: 1200, concurrency: 4 }; pB.probeSettings = { concurrency: 4, seconds: 1200, limit: 5000 };
assert.strictEqual(E.evaluate(B.convert([pA, pB], MAP, MAIN).evidence).structure, 'VALID'); // 键顺序不同不等于参数不同
refusal([round('A', jazz, allOk(jazz)), round('B', set, allOk(set))], /候选集不同/);
const stray = round('B', set, allOk(set)); stray.results.push({ url: 'https://c.test/zzz', result: { code: 'OK', latencyMs: 1 } });
refusal([round('A', set, allOk(set)), stray], /不属候选/);
const dup = round('B', set, allOk(set)); dup.results.push(dup.results[0]);
refusal([round('A', set, allOk(set)), dup], /结果重复/);
const badCode = round('B', set, allOk(set)); badCode.results[0].result.code = 'HTML_PAGE';
refusal([round('A', set, allOk(set)), badCode], /结果无效/);
const one = extra => [round('A', [extra], allOk([extra])), round('B', [extra], allOk([extra]))];
refusal(one(cand('x1', 'blues')), /映射缺少流派: blues/);
refusal(one(cand('x1', 'jazz', { slugs: ['jazz', 'rock'] })), /人工指定主分类/);
refusal(one(cand('x1', 'jazz', { slugs: ['all-stations'] })), /人工指定主分类/);
refusal(one(cand('x1', 'jazz', { exactOverlap: true })), /请使用测量时的主库/);
refusal(one(cand('x1', 'jazz', { names: ['x'.repeat(201)] })), /不符合 sidecar 契约/);
refusal(one(cand('x1', 'jazz', { url: 'https://u:p@c.test/x' })), /不符合 sidecar 契约/);

// 试听初筛：两轮均 OK 按较慢延迟升序、竖线转义；不足 3 台的分类另列仅一轮 OK 的候选。
const fast = cand('f1', 'rock', { names: ['A|B'] }), slow = cand('s1', 'rock'), only = cand('o1', 'rock'), tiny = ['p1', 'p2', 'p3'].map(id => cand(id, 'tiny'));
const list = set.concat(fast, slow, only, tiny), latency = url => ({ 'https://c.test/f1': 10, 'https://c.test/s1': 900, 'https://c.test/o1': 5 })[url] || 300;
const reports = [round('A', list, allOk(list), { latency }), round('B', list, Object.assign(allOk(list), { 'https://c.test/o1': 'NETWORK', 'https://c.test/p3': undefined }), { latency })]; // o1 第二轮失败、p3 第二轮未测
out = B.convert(reports, MAP, MAIN);
const md = B.shortlist(out.evidence, reports, 4), section = name => { const start = md.indexOf('## ' + name), end = md.indexOf('\n## ', start + 1); return md.slice(start, end === -1 ? undefined : end); };
const rows = text => text.split('\n').filter(l => /^\| \d+ \|/.test(l));
const rockSection = section('摇滚'), rockRows = rows(rockSection);
assert(md.includes('## 摇滚（候选 23，两轮均 OK 22）')); assert(rockSection.includes('A\\|B'));
assert.deepStrictEqual(rockRows.map(l => (l.match(/https:\/\/c\.test\/(\w+)/) || [])[1]), ['f1', 'r0', 'r1', 'r10'], '较慢延迟升序、同延迟按 URL、受每类上限约束');
assert(!rockSection.includes('/s1') && !rockSection.includes('/o1'), '两轮均 OK 已足 3 台时不列仅一轮 OK 的候选');
const tinySection = section('小类');
assert(md.includes('## 小类（候选 3，两轮均 OK 2）') && tinySection.includes('仅一轮 OK')); assert(tinySection.includes('https://c.test/p3 | 300 | - |'), '缺失轮次的延迟记 -');
assert(!md.includes('NaN') && !md.includes('undefined'));

// 单轮初筛：只出清单，不构成证据；延迟单列；每轮都 OK 即入选。
const single = B.assemble([reports[0]], MAP, MAIN, 1), singleMd = B.shortlist(single.evidence, [reports[0]], 4);
assert(singleMd.includes('单轮初筛') && singleMd.includes('## 摇滚（候选 23，本轮 OK 23）') && singleMd.includes('| # | 电台 | URL | 延迟 ms |'));
assert(singleMd.includes('https://c.test/f1 | 10 |') && !singleMd.includes('仅一轮 OK') && !singleMd.includes('undefined'));
assert.throws(() => B.assemble([reports[0]], MAP, MAIN, 2), /必须恰好提供两轮报告/);
assert.throws(() => B.convert([reports[0], reports[1], reports[0]], MAP, MAIN), /必须恰好提供两轮报告/);

// CLI：只写 --out/--shortlist；拒绝覆盖输入；结构不过不落文件；用法错误退出 2；映射非法退出 1。
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vradio-c3-bridge-'));
try {
  const write = (name, value) => { const f = path.join(root, name); fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); return f; };
  const files = [round('A', set, allOk(set)), round('B', set, allOk(set))].map((x, i) => write(i + '.json', x)), map = write('map.json', MAP), radio = write('radio.txt', MAIN), out = path.join(root, 'nested', 'evidence.json'), list = path.join(root, 'nested', 'list.md'); // 输出目录不存在时自动建
  const run = args => cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'tools/c3-rounds-to-evidence.js')].concat(args), { encoding: 'utf8', timeout: 15000 });
  let p = run(['--round', files[0], '--round', files[1], '--out', out, '--map', map, '--radio', radio, '--shortlist', list, '--per-category', '4']);
  assert.strictEqual(p.status, 0, p.stderr); const summary = JSON.parse(p.stdout);
  assert.strictEqual(summary.structure, 'VALID'); assert.strictEqual(summary.arithmetic, 'PASS'); assert.strictEqual(summary.decision, 'NO_GO'); assert.strictEqual(summary.sources.length, 4);
  const bytes = fs.readFileSync(out);
  assert.strictEqual(summary.evidenceSha256, crypto.createHash('sha256').update(bytes).digest('hex')); assert.strictEqual(E.evaluate(JSON.parse(bytes.toString('utf8'))).structure, 'VALID');
  assert(fs.readFileSync(list, 'utf8').includes('## 爵士（候选 250，两轮均 OK 250）'));
  // 用仓库真实主库（含重复 URL）和有效第一轮报告加测试专用第二轮副本走 CLI；只验工具兼容，不是真实第二轮。
  const firstReport = path.join(__dirname, '..', 'docs/test-reports/recommended-radio/2026-12-12T03-24-19-562Z/report.json');
  const realFirst = JSON.parse(fs.readFileSync(firstReport, 'utf8')), fakeSecond = write('real-round2-copy.json', Object.assign({}, realFirst, { startedAt: '2026-12-14T12:00:00.000Z' }));
  const realOut = path.join(root, 'real-main-evidence.json');
  p = run(['--round', firstReport, '--round', fakeSecond, '--out', realOut]);
  assert.strictEqual(p.status, 0, p.stderr); const realSummary = JSON.parse(p.stdout), realEvidence = JSON.parse(fs.readFileSync(realOut, 'utf8'));
  assert.strictEqual(realSummary.structure, 'VALID'); assert.strictEqual(E.evaluate(realEvidence).structure, 'VALID');
  assert(realEvidence.mainUrls.length > 0 && new Set(realEvidence.mainUrls).size === realEvidence.mainUrls.length);
  p = run(['--round', files[0], '--round', files[1], '--out', files[0], '--map', map, '--radio', radio]); assert.strictEqual(p.status, 1); assert.match(p.stderr, /不得覆盖/);
  p = run(['--round', files[0], '--round', files[0], '--out', path.join(root, 'x.json'), '--map', map, '--radio', radio]); assert.strictEqual(p.status, 1); assert.match(p.stderr, /至少间隔 48 小时/); // 同一份报告充当两轮
  p = run(['--round', files[0], '--map', map, '--radio', radio]); assert.strictEqual(p.status, 2); assert.match(p.stderr, /用法/);
  p = run(['--round', files[0], '--round', files[1], '--out', path.join(root, 'y.json'), '--map', write('bad.json', Object.assign({}, MAP, { rock: 7 })), '--radio', radio]); assert.strictEqual(p.status, 1); assert.match(p.stderr, /映射值必须/);
  p = run(['--round', files[0], '--round', files[1], '--out', path.join(root, 'z.json'), '--map', map, '--radio', radio, '--per-category', '0']); assert.strictEqual(p.status, 2);
  assert(!['x.json', 'y.json', 'z.json'].some(f => fs.existsSync(path.join(root, f))), '被拒绝的调用不得留下输出文件');
  assert.strictEqual(JSON.parse(fs.readFileSync(files[0], 'utf8')).startedAt, T1, '不得改写输入报告');
  // 单轮：只许出清单；带 --out、不带 --shortlist、清单路径撞上输入都拒绝。
  p = run(['--round', files[0], '--shortlist', path.join(root, 'one.md'), '--map', map, '--radio', radio]); assert.strictEqual(p.status, 0, p.stderr);
  assert.strictEqual(JSON.parse(p.stdout).mode, 'single-round-shortlist'); assert.strictEqual(JSON.parse(p.stdout).decision, 'NO_GO'); assert(fs.readFileSync(path.join(root, 'one.md'), 'utf8').includes('单轮初筛'));
  p = run(['--round', files[0], '--out', path.join(root, 's.json'), '--map', map, '--radio', radio]); assert.strictEqual(p.status, 2);
  p = run(['--round', files[0], '--map', map, '--radio', radio]); assert.strictEqual(p.status, 2);
  p = run(['--round', files[0], '--round', files[1], '--out', path.join(root, 'e2.json'), '--shortlist', files[0], '--map', map, '--radio', radio]); assert.strictEqual(p.status, 1); assert.match(p.stderr, /不得覆盖/);
  assert(!['s.json', 'e2.json'].some(f => fs.existsSync(path.join(root, f))));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('c3-evidence-bridge: two-round assembly, refusals and shortlist passed');
