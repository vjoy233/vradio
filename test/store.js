// Store 存储收敛层状态机确定性矩阵（docs/testing-strategy-2026-11.md §3 L1 store 行，P0a 批次交付）。
// 黑盒经 vm 沙箱装载 store.js（test/harness/fake-browser），FakeClock 驱动 300ms debounce，
// 可编程 fetch 桩模拟 /api/store GET/POST（含 r.ok 假/网络断失败注入），FakeBC hub 模拟多标签同步互投。
// 与 test/smoke.js 分工：smoke 测服务端 /api/store 侧（白名单/发号/413），本文件只测客户端 Store 模块。
// 覆盖矩阵（编号 = 文件内 [N] 分节）：
//   [0] FakeBC 装置契约：同名互投/异名隔离/不回发自身/close 语义/逐接收方深拷贝（review#37 P2-1）
//   [1] 白名单快照：snapshot 只收 KEYS（与 contracts/radio-keys.json 逐键比对，不双硬编码键数）
//   [2] set/remove 立即镜像（不等你 flush）
//   [3] 300ms 合批：连续写单次 POST、tick(299) 不发/tick(1) 发、新 set 重置窗口
//   [4] POST 成功才清 dirty/rev + 广播；失败（r.ok 假/网络断）保 dirty 保镜像
//   [5] 启动先重推 pending 再对账（AIbot P1-2：dirty 跨会话可达，镜像较新不被回滚）
//   [6] 收到他页消息保留未确认新写并重排上行（规则②由作废改延后）→ pull 重拉后端
//   [7] flush 读当前内存（规则①）
//   [8] file:// / 后端不可用 / 响应缺 data / bc 创建失败降级
//   [9] beforeunload/visibilitychange flush（规则③，keepalive 透传）
//   [10] 跨页 last-write-wins（未确认新写保留并延后上行；后推者胜）+ 同值幂等不重渲（P3-3 面）
//   [10b] 同浏览器双标签共享 FakeLS：他页直写共享镜像后本页内存基线重载（review#37 P1-2 生产修复面）
//   [10c] 跨浏览器（独立 LS/无 BC）：显式 pull 对账收敛 LWW
//   [10d] pull GET→apply 窗口（issue #144）：等待期间本地写不被迟到响应回滚、debounce flush 携带新写并保留服务端其余键；
//         等待期间改回与 base 相同仍须补推（issue #145 二轮）；baselineProg 仅进度变化不触发重载的既有分支在 _mergeServer 下保持（P3-3）
//   [10e] 共享 LS 双标签（issue #145）：他页 POST 在飞时本页新写；广播后旧快照响应不得回滚，新写留待上行
//   [11] apply 键级合并：缺键保留绝不 removeItem / 覆盖 / 仅 baselineProg 变化不触发（AIbot P3-3）
//   [12] 服务端 rev 只存不比（客户端不做 rev 仲裁）
//   [13] 首次迁移：后端空 + 本地有镜像 → boot 静默 flush 推上去（老用户无感）
//   [14] 空覆盖门（issue #42）：空库开局页 unload 不以全空快照清库（拦下发 pull 对账）；快照仅含提示态键
//        （radio.syncFreshness）不直推——先 GET 对账合并服务端键再推合并快照（按内容判定、不区分写者；对账失败不盲推；
//        PR#141 review P1/P2 面）；sawData 判据 = 服务端承载用户数据键（仅提示态键的库不算，goto→reload 面）；boot dirty
//        重推分支本地仅提示态时先合并再推（二轮 P1）；合并不覆盖对账等待期间的本地改键（二轮 P2，deferGet 注入）；
//        三个放行面（sawData 见过用户数据/合法删除空值表达/提示态键+用户数据键）+ 门后自愈
//   [15] flush 单飞串行 + 尾随重推：在飞不并发/补发读最新内存/旧快照终态不清新 dirty/keepalive 旁路
//        （review#37 P1-4 生产修复面；defer 后端手动 release 模拟乱序）
//   [16] 服务端 409 empty-overwrite 兼容（清 dirty + pull 收敛，防重试死锁——review#37 增量/review#43；409 在飞期间新写保留并补推，issue #145）+
//        keepalive 与在飞 POST 乱序完成：旧快照可暂时覆盖服务端，随后按 base 差异补推当前值（#37 增量 P1 / #145 二轮）
// 未覆盖项与原因：
//   - 真实 fetch keepalive 64KB 规范上限：浏览器网络栈约束，Store 只透传标志位（[9] 断言标志），上限行为不在本层；
//   - 真实 BroadcastChannel 跨进程/跨 origin/异步投递语义：FakeBC 为同 hub 同步互投（装置边界——异步投递/
//     跨进程时序不属本层，[0] 只冻结同名/异名/不回发/close/克隆五项桩契约）；
//   - localStorage QuotaExceeded 配额满降级（set/remove 的 try/catch 吞错）：FakeLS 不抛异常，本层无法复现；
//   - 服务端 /api/store 白名单/发号/413/重启续发号：smoke.js 已覆盖，见文件头分工说明；
//   - Store.rev 不持久化（页面刷新即失）后的对账行为：rev 只存不比（[12]），无仲裁逻辑可测。
// 异步排水坑：flush 内 fetch().then() 链在微任务排空——clock.tick() 同步触发回调后，断言前必须
// setImmediate 兜底排水（drain 两轮），否则 dirty/rev/body 断言读到中间态。
const assert = require('assert');
const { sandbox, loadStore, bcHub, FakeLS } = require('./harness/fake-browser');
const { FakeClock } = require('./harness/fake-clock');

let pass = 0, fail = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(
  () => { pass++; console.log('  ✓', name); },
  e => { fail++; console.error('  ✗', name, '\n     ', String(e && e.message || e).split('\n')[0]); });
const drain = async () => { for (let i = 0; i < 2; i++) await new Promise(r => setImmediate(r)); }; // 微任务排水

// 可编程假后端：GET /api/store → {data, rev}；POST 全量覆盖 + rev 发号；fail*/reject* 注入失败路径。
// defer=true 时 POST 响应挂起不落定，由 release(i, resp) 手动放行（乱序响应矩阵——review#37 P1-4：
// 真实 flush 可被 debounce/unload/手动重叠触发，完成顺序不受调用顺序约束）
const mkBackend = () => {
  const be = {
    calls: [], rev: 0, data: {},
    failGet: false, rejectGet: false, failPost: false, rejectPost: false, defer: false, deferGet: false,
    posts() { return be.calls.filter(c => c.m === 'POST'); },
    _waiters: [], _getWaiters: [],
    releaseGet(i) { // 放行第 i 个挂起的 GET（deferGet）——响应按放行时刻的服务端状态生成（真服务端处理请求时读盘）
      const w = be._getWaiters[i];
      if (!w) throw new Error('无挂起 GET #' + i);
      be._getWaiters[i] = null;
      w.res({ ok: true, json: () => Promise.resolve({ data: be.data, rev: be.rev }) });
    },
    release(i, resp) { // resp: 'ok' | 'fail' | 'reject' | 'empty409'——放行第 i 个挂起的 POST（按调用序）
      const w = be._waiters[i];
      if (!w) throw new Error('无挂起 POST #' + i);
      be._waiters[i] = null;
      if (resp === 'reject') return w.res(Promise.reject(new Error('网络断（release 注入）')));
      if (resp === 'empty409') return w.res({ ok: false, status: 409, json: () => Promise.resolve({ ok: false, code: 'empty-overwrite', error: '拒绝以全空快照覆盖非空存储' }) });
      if (resp === 'fail') return w.res({ ok: false, status: 500, json: () => Promise.resolve({ ok: false }) });
      try { be.data = JSON.parse(w.body).data; } catch (_) {} // 全量覆盖（服务端语义）
      be.rev++;
      w.res({ ok: true, json: () => Promise.resolve({ ok: true, rev: be.rev }) });
    },
    fetch(url, opt) {
      opt = opt || {};
      const m = opt.method || 'GET';
      be.calls.push({ m, url, body: opt.body, keepalive: !!opt.keepalive });
      if (m === 'GET') {
        if (be.deferGet) return new Promise(res => be._getWaiters.push({ res })); // 挂起待 releaseGet（对账等待窗口注入）
        if (be.rejectGet) return Promise.reject(new Error('网络断（GET 注入）'));
        if (be.failGet) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) }); // 缺 data 形态
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: be.data, rev: be.rev }) });
      }
      if (be.defer) return new Promise(res => be._waiters.push({ body: opt.body, res })); // 挂起待 release
      if (be.rejectPost) return Promise.reject(new Error('网络断（POST 注入）'));
      if (be.failPost) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ ok: false }) });
      try { be.data = JSON.parse(opt.body).data; } catch (_) {} // 全量覆盖（服务端语义）
      be.rev++;
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, rev: be.rev }) });
    },
  };
  return be;
};

// 单标签装配：可编程后端 + FakeClock + App.applyServerStore spy；noBoot 时不 init/boot（纯 apply 级用例）
const mkTab = async over => {
  const spy = { n: 0 };
  const be = over.be || mkBackend();
  const clock = over.clock || new FakeClock(0);
  const g = { App: { applyServerStore() { spy.n++; } } };
  if (over.bcBroken) g.BroadcastChannel = function () { throw new Error('BroadcastChannel 不可用'); };
  const sb = sandbox({ clock, fetch: be.fetch, ls: over.ls, lsSeed: over.lsSeed, bcHub: over.hub, location: over.location, globals: g });
  const Store = loadStore(sb);
  if (!over.noBoot) { Store.init(); await Store.boot(); await drain(); }
  return { sb, Store, be, spy, clock };
};
const bodyData = p => JSON.parse(p.body).data;

(async () => {
  console.log('[0] FakeBC 装置契约：同名互投/异名隔离/不回发自身/关闭语义/消息克隆（review#37 P2-1）');
  await ok('同名互投、异名隔离：store 广播只达同名通道，异名通道零触达', async () => {
    const hub = bcHub();
    const a = new hub.FakeBC('vradio'), b = new hub.FakeBC('vradio'), other = new hub.FakeBC('unrelated');
    let got = 0, noise = 0;
    b.onmessage = () => { got++; };
    other.onmessage = () => { noise++; };
    a.postMessage('store');
    assert.strictEqual(got, 1, '同名通道必须收到');
    assert.strictEqual(noise, 0, '异名通道绝不能收到（旧桩全 hub 互投是装置缺陷）');
  });
  await ok('不回发自身；close 后 postMessage 抛错且不再接收', async () => {
    const hub = bcHub();
    const a = new hub.FakeBC('vradio'), b = new hub.FakeBC('vradio');
    let self = 0, bGot = 0;
    a.onmessage = () => { self++; };
    b.onmessage = () => { bGot++; };
    a.postMessage('store');
    assert.strictEqual(self, 0, '不得回发自身');
    assert.strictEqual(bGot, 1);
    a.close();
    assert.throws(() => a.postMessage('store'), /close/, 'close 后发送必须抛错（spec 口径）');
    b.postMessage('store');
    assert.strictEqual(bGot, 1, 'close 后不再接收');
  });
  await ok('消息对象深拷贝投递：接收方改写不影响他方（结构化克隆近似）', async () => {
    const hub = bcHub();
    const a = new hub.FakeBC('vradio'), b1 = new hub.FakeBC('vradio'), b2 = new hub.FakeBC('vradio');
    let d1 = null, d2 = null;
    b1.onmessage = e => { d1 = e.data; d1.x = 1; };
    b2.onmessage = e => { d2 = e.data; };
    a.postMessage({ k: 'v' });
    assert.deepStrictEqual(d2, { k: 'v' }, '他页改写不得串扰（深拷贝语义）');
  });

  console.log('[1] 白名单快照：snapshot() 只收 KEYS 契约键');
  const CONTRACT_KEYS = Object.keys(JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'contracts', 'radio-keys.json'), 'utf8')).keys);
  const arr = r => [].slice.call(r); // vm 跨 realm 数组原型失配：deepStrictEqual 前先展开（同 test/player.js 法）
  await ok('KEYS 与 contracts/radio-keys.json 逐键一致（契约单一来源，review#37 P3——不双硬编码键数）', async () => {
    const t = await mkTab({});
    assert.deepStrictEqual(arr(t.Store.KEYS), CONTRACT_KEYS, 'KEYS 必须与契约文件同序同集合');
    t.Store.KEYS.forEach((k, i) => t.sb.localStorage.setItem(k, 'v' + i));
    const sn = t.Store.snapshot();
    assert.strictEqual(Object.keys(sn).length, CONTRACT_KEYS.length, '快照键数应为契约键数');
    t.Store.KEYS.forEach((k, i) => assert.strictEqual(sn[k], 'v' + i, '快照值应与镜像一致：' + k));
  });
  await ok('白名单外键不入快照（radio.logos/radio.storeDirty/feat.* 等）', async () => {
    const t = await mkTab({});
    ['radio.logos', 'radio.storeDirty', 'feat.uiRefresh', 'radio.customX'].forEach(k => t.sb.localStorage.setItem(k, 'x'));
    assert.strictEqual(Object.keys(t.Store.snapshot()).length, 0, '白名单外键必须全部被排除');
  });
  await ok('未写入键（getItem null）不入；空串值入（排除条件 = v != null，store.js:40）', async () => {
    const t = await mkTab({});
    t.sb.localStorage.setItem('radio.vol', '');
    assert.deepStrictEqual(Object.keys(t.Store.snapshot()), ['radio.vol'], '仅写入过的键入快照（空串也算有值）');
  });

  console.log('[2] set/remove 立即镜像：不等你 flush');
  await ok('set 即写 localStorage 且 get 读到（0ms 内、未 tick/未 flush）', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '66');
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '66', 'set 必须同步写镜像（写放大护栏的前提）');
    assert.strictEqual(t.Store.get('radio.vol'), '66', 'get 读镜像');
  });
  await ok('remove 即删镜像', async () => {
    const t = await mkTab({});
    t.Store.set('radio.view', 'grid');
    t.Store.remove('radio.view');
    assert.strictEqual(t.sb.localStorage.getItem('radio.view'), null, 'remove 必须同步删镜像');
    assert.strictEqual(t.Store.get('radio.view'), null);
  });

  console.log('[3] 300ms 合批：连续写单次 flush，窗口边界与重置');
  await ok('连续两 set → tick(299) 不发 / tick(1) 到点恰 1 次 POST，body 含两键', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '1');
    t.Store.set('radio.theme', 'dark');
    t.clock.tick(299);
    assert.strictEqual(t.be.posts().length, 0, '299ms 不得提前 flush');
    t.clock.tick(1);
    await drain();
    const posts = t.be.posts();
    assert.strictEqual(posts.length, 1, '连续写必须合批为单次 POST（写放大护栏）');
    assert.strictEqual(bodyData(posts[0])['radio.vol'], '1', '合批 body 应含第一键');
    assert.strictEqual(bodyData(posts[0])['radio.theme'], 'dark', '合批 body 应含第二键');
  });
  await ok('新 set 重置窗口：299ms 处再写 → 重新计满 300ms 才发', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '1');
    t.clock.tick(299);
    t.Store.set('radio.view', 'grid'); // 重置窗口（schedule clearTimeout 重排）
    t.clock.tick(299);
    assert.strictEqual(t.be.posts().length, 0, '重置后原窗口到点不得 flush');
    t.clock.tick(1);
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '新窗口 300ms 到点 flush 恰一次');
  });

  console.log('[4] POST 成功才清 dirty/rev；失败保 dirty 保镜像');
  await ok('成功 → dirty 清 + rev 收敛响应值 + 广播 store 恰一次', async () => {
    const t = await mkTab({});
    const probe = new t.sb.BroadcastChannel('vradio'); // 同名观察通道（FakeBC 现按 name 过滤，异名收不到——review#37 P2-1）
    let bcs = 0; probe.onmessage = () => { bcs++; };
    t.Store.dirty = true;
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), '1', 'dirty 是持久化标记 radio.storeDirty');
    t.Store.set('radio.favs', '["n"]');
    const r0 = t.Store.rev;
    await t.Store.flush(); await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '成功后必须清 dirty');
    assert.strictEqual(t.Store.rev, t.be.rev, 'rev 必须收敛为服务端响应值');
    assert.notStrictEqual(t.Store.rev, r0, 'rev 应被响应更新');
    assert.strictEqual(bcs, 1, '成功 flush 必须广播 store 恰一次');
  });
  await ok('r.ok 假（超限被拒等）→ dirty 保 + 镜像保 + rev 不动 + 不广播（AIbot P2-3）', async () => {
    const t = await mkTab({});
    const probe = new t.sb.BroadcastChannel('vradio'); // 同名观察通道（FakeBC 现按 name 过滤，异名收不到——review#37 P2-1）
    let bcs = 0; probe.onmessage = () => { bcs++; };
    t.Store.set('radio.favs', '["keep"]');
    t.Store.dirty = true;
    const r0 = t.Store.rev;
    t.be.failPost = true;
    await t.Store.flush(); await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), '1', '写失败必须保 dirty');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["keep"]', '写失败必须保镜像');
    assert.strictEqual(t.Store.rev, r0, '失败不得更新 rev');
    assert.strictEqual(bcs, 0, '失败不得广播');
  });
  await ok('fetch reject（网络断）→ 同样置 dirty 保镜像', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '7');
    t.Store.dirty = false; // 先清以便观察「失败重新置脏」而非「保持脏」
    t.be.rejectPost = true;
    await t.Store.flush(); await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), '1', '网络异常必须置 dirty');
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '7', '网络异常必须保镜像');
  });

  console.log('[5] 启动先重推 pending 再对账（AIbot P1-2：dirty 跨会话可达，镜像较新不被回滚）');
  await ok('dirty 会话（同 FakeLS 重载模拟旧会话恢复）：boot 走 flush 重推镜像，不 apply 后端 data', async () => {
    const be = mkBackend();
    be.data = { 'radio.favs': '["server"]', 'radio.vol': '1' }; be.rev = 9; // 失败期后端被别的端写过
    const ls = new FakeLS({ 'radio.favs': '["local"]', 'radio.storeDirty': '1' }); // 上一会话 POST 失败遗留
    const t = await mkTab({ be, ls });
    assert.strictEqual(t.Store.mode, 'server', 'boot 应进 server 模式');
    assert.strictEqual(t.be.posts().length, 1, 'dirty 启动必须先重推（flush）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["local"]', '镜像较新：不得被后端 data 回滚（P1-2 核心）');
    assert.strictEqual(t.be.data['radio.favs'], '["local"]', '重推必须把本地镜像写上后端');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '重推成功清 dirty');
    assert.strictEqual(t.spy.n, 0, '重推路径不 apply（后端 data 不进内存，store.js:53）');
    assert.strictEqual(t.Store.rev, 10, 'rev 收敛为 POST 响应值');
  });
  await ok('对照组：无 dirty boot → 后端为准 apply 覆盖本地', async () => {
    const be = mkBackend();
    be.data = { 'radio.favs': '["server-new"]' }; be.rev = 3;
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["local-old"]' } });
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["server-new"]', '干净启动后端为准（对账语义）');
    assert.strictEqual(t.spy.n, 1, 'apply 变化应触发 applyServerStore');
  });

  console.log('[6] 收到他页已落库广播保留未确认新写并重排上行（规则②由作废改延后）→ pull 重拉后端');
  await ok('本页 pending 遇到他页 flush 广播不丢：先重拉后端，debounce 到点带新写上行', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.vol': '10' }; be.rev = 3;
    const A = await mkTab({ hub, clock, be });
    const B = await mkTab({ hub, clock, be });
    const a0 = A.spy.n;
    A.Store.set('radio.theme', 'dark'); // A 的 pending（尚未推送）
    B.Store.set('radio.vol', '99');
    await B.Store.flush(); await drain(); // B 推送 → 广播 → A pull（A 未确认新写保留，merge 后重排 debounce）
    assert.strictEqual(be.posts().length, 1, '仅 B 应有一次 POST');
    assert.strictEqual(be.data['radio.theme'], undefined, 'A 的 pending 新值尚未上行（B 的快照不含）');
    assert.strictEqual(A.sb.localStorage.getItem('radio.vol'), '99', 'A pull 后应应用 B 推的后端值');
    assert.strictEqual(A.sb.localStorage.getItem('radio.theme'), 'dark', 'pull 缺键保留本地（theme 不被后端删除）');
    assert.strictEqual(A.spy.n, a0 + 1, 'A 的 pull 应用 vol 变化应恰触发一次 applyServerStore');
    clock.tick(300); await drain();
    assert.strictEqual(be.posts().length, 2, 'A 的 debounce 到点补推合并快照');
    assert.strictEqual(be.data['radio.theme'], 'dark', 'A 未确认新写最终上行（规则②改为延后，不再作废）');
    assert.strictEqual(be.data['radio.vol'], '99', 'A 补推保留 B 已落库的其余键');
  });

  console.log('[7] flush 读当前内存（规则①）：序列化时点在 flush 执行时');
  await ok('pending 期间继续 set → 到点 flush 的 body 是最新内存值', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '1'); // t=0 调度窗口至 300
    t.clock.tick(299);
    t.Store.set('radio.vol', '2'); // 窗口内续写：重置窗口至 599（schedule 每写重排，写永不进旧快照）
    t.clock.tick(300);             // t=599 到点
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '恰一次 flush');
    assert.strictEqual(bodyData(t.be.posts()[0])['radio.vol'], '2', 'flush 必须读执行时内存（规则①），不得用调度时旧值');
  });
  await ok('手动 flush 读当前内存，且消化 pending（之后 tick 无二次 POST）', async () => {
    const t = await mkTab({});
    t.Store.set('radio.theme', 'a');
    t.Store.set('radio.theme', 'b');
    const n0 = t.be.posts().length;
    await t.Store.flush(); await drain();
    assert.strictEqual(bodyData(t.be.posts()[t.be.posts().length - 1])['radio.theme'], 'b', '手动 flush 读当前内存');
    t.clock.tick(300); await drain();
    assert.strictEqual(t.be.posts().length, n0 + 1, 'flush 必须清掉 pending（store.js:78），不得二次 POST');
  });

  console.log('[8] 降级：file:// 短路 / 后端不可用留 local / 响应缺 data / bc 创建失败');
  await ok('file:// → boot 短路零 fetch，flush/pull 短路零 POST，镜像即全部', async () => {
    const t = await mkTab({ location: { protocol: 'file:' } });
    assert.strictEqual(t.Store.mode, 'local', 'file:// 必须留 local 模式（store.js:43）');
    assert.strictEqual(t.be.calls.length, 0, 'file:// boot 不得发任何 fetch');
    t.Store.set('radio.vol', '5');
    await t.Store.flush(); await drain();
    await t.Store.pull(); await drain();
    assert.strictEqual(t.be.calls.length, 0, 'local 模式 flush/pull 一律短路');
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '5', '镜像即全部');
    assert.strictEqual(t.Store.dirty, false, 'file:// 本地写入不产生 HTTP 重推标记');
  });
  await ok('http 后端 GET reject → boot 吞错留 local，镜像原样', async () => {
    const be = mkBackend(); be.rejectGet = true;
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["m"]' } });
    assert.strictEqual(t.Store.mode, 'local', '后端不可用必须降级 local（store.js:55）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["m"]', '降级不丢镜像');
  });
  await ok('GET 响应缺 data（非契约形态）→ 留 local 不 apply', async () => {
    const be = mkBackend(); be.failGet = true; // 响应 {error} 无 data
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["m"]' } });
    assert.strictEqual(t.Store.mode, 'local', '响应缺 data 不得进 server 模式（store.js:46）');
    assert.strictEqual(t.spy.n, 0, '不得 apply');
  });
  await ok('首次读取失败后的本地改动立即留 dirty，重载恢复先推镜像不回滚', async () => {
    for (const failure of ['failGet', 'rejectGet']) {
      const be = mkBackend(); be.data = { 'radio.favs': '["旧服务端"]' }; be[failure] = true;
      const ls = new FakeLS({ 'radio.favs': '["旧镜像"]', 'radio.baselineProg': '["旧进度"]' });
      const t = await mkTab({ be, ls });
      t.Store.set('radio.favs', '["离线新增"]');
      t.Store.remove('radio.baselineProg');
      assert.strictEqual(t.Store.dirty, true, '读失败降级后的改动必须立即持久化 dirty');
      t.clock.tick(300); await drain();
      assert.strictEqual(be.posts().length, 0, '未知服务端状态不直接提交');
      be[failure] = false;
      const next = await mkTab({ be, ls });
      assert.strictEqual(next.Store.get('radio.favs'), '["离线新增"]');
      assert.strictEqual(be.data['radio.favs'], '["离线新增"]');
      assert.strictEqual(next.Store.get('radio.baselineProg'), null);
      assert.strictEqual(next.Store.dirty, false, '重推成功后才清 dirty');
    }
  });
  await ok('首次读取失败后的独立 remove 也立即留 dirty', async () => {
    const be = mkBackend(); be.failGet = true;
    const t = await mkTab({ be, lsSeed: { 'radio.baselineProg': '["旧进度"]' } });
    t.Store.remove('radio.baselineProg');
    assert.strictEqual(t.Store.dirty, true);
    assert.strictEqual(t.Store.get('radio.baselineProg'), null);
  });
  await ok('首次读取失败但没有本地写入，恢复后仍以后端为准', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["后端新值"]' }; be.failGet = true;
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["旧镜像"]' } });
    assert.strictEqual(t.Store.dirty, false, '不能仅因读取失败就把旧镜像认作新改动');
    be.failGet = false;
    await t.Store.boot(); await drain();
    assert.strictEqual(t.Store.get('radio.favs'), '["后端新值"]');
    assert.strictEqual(be.posts().length, 0, '无改动不覆盖后端');
  });
  await ok('BroadcastChannel 创建失败 → init 容错 bc=null，flush 照常成功（store.js:25-27）', async () => {
    const t = await mkTab({ bcBroken: true });
    assert.strictEqual(t.Store.bc, null, 'bc 创建失败必须容错为 null');
    t.Store.set('radio.vol', '8');
    await t.Store.flush(); await drain(); // 不抛即通过
    assert.strictEqual(t.be.posts().length, 1, 'bc 缺失不影响推送');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '推送成功清 dirty');
  });
  await ok('pull 的 GET 失败 → 静默吞错本地不动', async () => {
    const be = mkBackend(); be.data = { 'radio.vol': '9' }; be.rev = 1;
    const t = await mkTab({ be });
    be.rejectGet = true;
    await t.Store.pull(); await drain(); // 不抛即通过
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '9', 'pull 失败本地保持原值');
  });

  console.log('[9] beforeunload / visibilitychange flush（规则③）');
  await ok('beforeunload → keepalive POST，300ms 窗口内改动不丢', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '88'); // 未到 300ms
    assert.ok(t.sb._winEv.beforeunload && t.sb._winEv.beforeunload.length, 'init 必须注册 beforeunload 监听');
    t.sb._winEv.beforeunload.forEach(fn => fn());
    await drain();
    const posts = t.be.posts();
    assert.strictEqual(posts.length, 1, 'unload flush 必须发出');
    assert.ok(posts[0].keepalive, 'unload flush 必须 keepalive=true（可穿 unload）');
    assert.strictEqual(bodyData(posts[0])['radio.vol'], '88', '窗口内改动必须进 body（防关页丢写）');
  });
  await ok('visibilitychange：hidden=true flush（有写面）；hidden=false 不 flush', async () => {
    const t = await mkTab({});
    t.Store.set('radio.vol', '9'); // 有写面：快照非空，断言 flush 机制本身（空快照面归 [14] 门管）
    t.sb.document.hidden = true;
    t.sb.document.dispatch('visibilitychange');
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '切后台必须 flush');
    assert.ok(t.be.posts()[0].keepalive, 'visibility flush 同样 keepalive');
    t.sb.document.hidden = false;
    t.sb.document.dispatch('visibilitychange');
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '前台可见不得 flush');
  });

  console.log('[10] 多标签 last-write-wins（未确认新写保留并延后上行；后推者胜）+ 同值幂等不重渲');
  await ok('两页先后写 → 广播后 B 未确认新写不丢、debounce 后推覆盖 A；A 经 pull 收敛', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.vol': '5' }; be.rev = 1;
    const A = await mkTab({ hub, clock, be });
    const B = await mkTab({ hub, clock, be });
    const a0 = A.spy.n, b0 = B.spy.n;
    A.Store.set('radio.vol', '10');
    B.Store.set('radio.vol', '20');
    await A.Store.flush(); await drain(); // A 先推 '10' → 广播 → B pull：B 未确认新写保留并重排 debounce
    assert.strictEqual(be.data['radio.vol'], '10', 'A 先推落库');
    assert.strictEqual(B.sb.localStorage.getItem('radio.vol'), '20', 'B 未确认新写不得被 A 的旧响应回滚');
    assert.strictEqual(B.Store.mem['radio.vol'], '20', 'B 内存基线保持 20');
    assert.strictEqual(B.spy.n, b0, 'B 无服务端新值可 apply：未触发重载');
    clock.tick(300); await drain(); // B 重排的 debounce 到点 → 后推 '20' → 广播 → A pull
    assert.strictEqual(be.data['radio.vol'], '20', '后推者胜（显式 last-write-wins）');
    assert.strictEqual(A.sb.localStorage.getItem('radio.vol'), '20', '先推页经广播 pull 收敛到后推值');
    assert.strictEqual(A.spy.n, a0 + 1, 'A 恰好一次 applyServerStore');
  });
  await ok('同值幂等：他页广播重拉同值 → apply 返回 changed=false，applyServerStore 不触发', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.vol': '20' }; be.rev = 1;
    const A = await mkTab({ hub, clock, be });
    const B = await mkTab({ hub, clock, be });
    const b0 = B.spy.n;
    await A.Store.flush(); await drain(); // A 推同值快照 → 广播 → B pull
    assert.strictEqual(be.data['radio.vol'], '20', '后端值不变');
    assert.strictEqual(B.spy.n, b0, '同值 apply 不触发 applyServerStore（防多余重渲，P3-3 面）');
    assert.strictEqual(B.Store.apply({ 'radio.vol': '20' }), false, 'apply 同值必须返回 changed=false（store.js:74）');
  });

  console.log('[10b] 同浏览器多标签（共享 FakeLS + 共享 hub）：他页写共享镜像后本页内存基线仍须重载（review#37 P1-2）');
  await ok('A 写+flush → B 镜像早已同步（A 直写共享 LS），B pull 后 App 内存必须重载', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.vol': '5' }; be.rev = 1;
    const shared = new FakeLS();
    const A = await mkTab({ hub, clock, be, ls: shared });
    const B = await mkTab({ hub, clock, be, ls: shared }); // 同浏览器第二标签：同一 localStorage 实例（真实同源标签页形态）
    const b0 = B.spy.n, a0 = A.spy.n;
    assert.strictEqual(B.sb.localStorage.getItem('radio.vol'), '5', '装置前提：两页共享同一镜像');
    A.Store.set('radio.vol', '99'); // A 写共享镜像 + A 内存基线
    await A.Store.flush(); await drain(); // 落库 + 广播 → B pull
    assert.strictEqual(B.sb.localStorage.getItem('radio.vol'), '99', '镜像侧早已同步（这正是旧判定漏掉内存重载的原因）');
    assert.strictEqual(B.Store.mem['radio.vol'], '99', 'B 内存基线必须更新');
    assert.strictEqual(B.spy.n, b0 + 1, '镜像相同但内存旧 → 必须重载 App（P1-2 修复面：只看镜像会跳过）');
    assert.strictEqual(A.spy.n, a0, 'A 自身不受广播影响（postMessage 不回发自身）');
  });
  await ok('同浏览器下仅 baselineProg 变化：镜像已同步（无 LS 写入）仍抑制重载（防基线期整表重渲不回退）', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    const shared = new FakeLS();
    const A = await mkTab({ hub, clock, be, ls: shared });
    const B = await mkTab({ hub, clock, be, ls: shared });
    const b0 = B.spy.n;
    A.Store.set('radio.baselineProg', '25');
    await A.Store.flush(); await drain();
    assert.strictEqual(B.sb.localStorage.getItem('radio.baselineProg'), '25', '进度值进共享镜像');
    assert.strictEqual(B.Store.mem['radio.baselineProg'], '25', '内存基线更新（进度本身入基线）');
    assert.strictEqual(B.spy.n, b0, '仅 baselineProg 的内存差异不得触发重载（P3-3 语义保持）');
  });

  console.log('[10c] 跨浏览器/无 BC 通道（独立 LS + 独立 hub）：显式 pull 对账收敛 LWW');
  await ok('两浏览器各自 LS：后写者 flush 落库，先写者显式 pull 收敛（无广播，boot/pull 是唯一入口）', async () => {
    const clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.favs': '["sv"]' }; be.rev = 1;
    const A = await mkTab({ clock, be, lsSeed: { 'radio.favs': '["a"]' } }); // A 浏览器
    assert.strictEqual(A.sb.localStorage.getItem('radio.favs'), '["sv"]', 'A 干净 boot 后端为准');
    const B = await mkTab({ clock, be, lsSeed: { 'radio.favs': '["b"]' } }); // B 浏览器（独立 LS、无共享 hub）
    A.Store.set('radio.favs', '["A2"]');
    await A.Store.flush(); await drain();
    assert.strictEqual(be.data['radio.favs'], '["A2"]', 'A 推送落库');
    await B.Store.pull(); await drain(); // 无 BC 通道：B 靠显式 pull（真实等价 = 下次 boot 对账）
    assert.strictEqual(B.sb.localStorage.getItem('radio.favs'), '["A2"]', 'B 收敛到后端最新');
    assert.strictEqual(B.Store.mem['radio.favs'], '["A2"]', 'B 内存基线同步');
  });

  console.log('[10d] pull GET→apply 窗口（issue #144）：等待期间的本地写不被迟到响应回滚');
  await ok('pull GET 挂起期间新增收藏 → 响应不回滚，debounce flush 固化新收藏并保留服务端其余键', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["旧表"]' }; be.rev = 1;
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["旧表"]' } });
    be.data = { 'radio.favs': '["旧表"]', 'radio.theme': 'dark', 'radio.vol': '5' }; be.rev = 3; // 服务端已有他端写入
    be.deferGet = true;
    const n0 = t.spy.n;
    const p = t.Store.pull(); await drain(); // pull 的 GET 挂起
    assert.strictEqual(be._getWaiters.length, 1, '前置：pull GET 已发出并挂起');
    t.Store.set('radio.favs', '["本页新增"]'); // GET 在飞期间用户新增收藏
    be.releaseGet(0); await p; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["本页新增"]', '等待期间的本地写不得被迟到响应回滚');
    assert.strictEqual(t.Store.mem['radio.favs'], '["本页新增"]', '内存基线也不得回退');
    assert.strictEqual(t.sb.localStorage.getItem('radio.theme'), 'dark', '未在等待期间改动的服务端键照常汇入');
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '5', '未在等待期间改动的服务端键照常汇入（vol）');
    assert.strictEqual(t.spy.n, n0 + 1, '服务端 theme/vol 汇入经 apply 回写链恰触发一次重载');
    assert.strictEqual(be.data['radio.favs'], '["旧表"]', '前置：debounce 未到点，尚未 POST');
    t.clock.tick(300); await drain(); // 到点 debounce flush
    assert.strictEqual(be.posts().length, 1, '后续 debounce flush 已发出');
    const pushed = bodyData(be.posts()[0]);
    assert.strictEqual(pushed['radio.favs'], '["本页新增"]', '后续 flush 携带新收藏');
    assert.strictEqual(pushed['radio.theme'], 'dark', '合并快照保留服务端其余键');
    assert.strictEqual(pushed['radio.vol'], '5', '合并快照保留服务端其余键（vol）');
    assert.strictEqual(be.data['radio.favs'], '["本页新增"]', '新收藏最终固化到服务端');
  });
  await ok('pull _mergeServer 的 baselineProg 边界：本地进度不被回滚，服务端/本地进度单独变化均不触发重载（P3-3）', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["a"]', 'radio.baselineProg': '10' }; be.rev = 1;
    const t = await mkTab({ be });
    const n0 = t.spy.n;
    be.data = { 'radio.favs': '["a"]', 'radio.baselineProg': '20' }; be.rev = 2; // 服务端仅进度前进
    be.deferGet = true;
    const p = t.Store.pull(); await drain();
    be.releaseGet(0); await p; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.baselineProg'), '20', '未在等待期间改动的服务端进度照常汇入');
    assert.strictEqual(t.Store.mem['radio.baselineProg'], '20', '进度内存基线同步');
    assert.strictEqual(t.spy.n, n0, '仅 baselineProg 变化不得触发 applyServerStore（P3-3 保持）');

    be.data = { 'radio.favs': '["a"]', 'radio.baselineProg': '30' }; be.rev = 3; // 第二次 pull，等待期间本地写进度
    const p2 = t.Store.pull(); await drain();
    assert.strictEqual(be._getWaiters.filter(Boolean).length, 1, '前置：第二次 pull GET 已发出并挂起');
    t.Store.set('radio.baselineProg', '25');
    be.releaseGet(1); await p2; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.baselineProg'), '25', '等待期间的本地进度不得被迟到响应回滚');
    assert.strictEqual(t.Store.mem['radio.baselineProg'], '25', '本地进度内存基线保持');
    assert.strictEqual(be.data['radio.baselineProg'], '30', '前置：debounce 未到点，服务端进度暂未改动');
    t.clock.tick(300); await drain();
    assert.strictEqual(bodyData(be.posts()[0])['radio.baselineProg'], '25', '本地进度随后续 debounce flush 上行');
    assert.strictEqual(be.data['radio.baselineProg'], '25', '本地进度最终固化到服务端');
    assert.strictEqual(t.spy.n, n0, '进度单独变化全程不触发重载');
  });
  await ok('共享 LS + BC 下 pull 的提示键语义：本地有值即不汇入，待推提示不被回滚，服务端新值随后由写页广播收敛', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    const oldHint = JSON.stringify({ disabled: false, reminderDays: 14 });
    const newHint = JSON.stringify({ disabled: true, reminderDays: 14 });
    be.data = { 'radio.favs': '["a"]', 'radio.syncFreshness': oldHint }; be.rev = 1;
    const shared = new FakeLS({ 'radio.favs': '["a"]', 'radio.syncFreshness': oldHint });
    const A = await mkTab({ hub, clock, be, ls: shared });
    const B = await mkTab({ hub, clock, be, ls: shared });
    const a0 = A.spy.n, b0 = B.spy.n;
    A.Store.set('radio.syncFreshness', newHint); // A 的待推提示写：共享镜像已是新值，A 的 debounce 未到点
    await B.Store.pull(); await drain(); // 服务端仍是旧提示；pull 必须保留本地有值的提示键
    assert.strictEqual(shared.getItem('radio.syncFreshness'), newHint, 'pull 不得用服务端旧提示回滚共享镜像中的待推写');
    assert.strictEqual(be.data['radio.syncFreshness'], oldHint, '前置：服务端尚未收到 A 的提示写');
    assert.strictEqual(B.spy.n, b0, '提示键不参与 apply：旧值不汇入、不触发重载');
    clock.tick(300); await drain(); // A 的 debounce 上行新提示 → 广播 → B pull
    assert.strictEqual(be.data['radio.syncFreshness'], newHint, 'A 的待推提示随后照常落库');
    assert.strictEqual(shared.getItem('radio.syncFreshness'), newHint, '双方镜像收敛为新提示');
    assert.strictEqual(A.spy.n, a0, 'A 自身不被广播重载');
    assert.strictEqual(B.spy.n, b0, '提示键同值不触发 applyServerStore（B 全程不重载）');
  });
  await ok('他页已写共享镜像/服务端而广播未到，pull 等待期间改回与 base 相同 → 仍补推，不丢写', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["v1"]' }; be.rev = 1;
    const shared = new FakeLS({ 'radio.favs': '["v1"]' });
    const t = await mkTab({ be, ls: shared }); // 干净 boot：base = 共享镜像 = v1
    be.data = { 'radio.favs': '["v2"]' }; be.rev = 2; // 他页已落库
    shared.setItem('radio.favs', '["v2"]'); // 他页已写共享镜像，广播尚未到达本页（本页 base 仍 v1）
    be.deferGet = true;
    const p = t.Store.pull(); await drain();
    assert.strictEqual(be._getWaiters.filter(Boolean).length, 1, '前置：pull GET 已发出并挂起');
    t.Store.set('radio.favs', '["v1"]'); // 等待期间用户改回与 base 相同的值
    be.releaseGet(0); await p; await drain();
    assert.strictEqual(shared.getItem('radio.favs'), '["v1"]', '本地回写不被迟到响应覆盖');
    assert.strictEqual(be.data['radio.favs'], '["v2"]', '前置：服务端仍是中间值，镜像与服务端分叉');
    t.clock.tick(300); await drain();
    assert.strictEqual(be.posts().length, 1, '必须重排 debounce 补推一次（不能因 base 相同而误判已收敛）');
    assert.strictEqual(bodyData(be.posts()[0])['radio.favs'], '["v1"]', '补推携带用户改回后的值');
    assert.strictEqual(be.data['radio.favs'], '["v1"]', '镜像与服务端重新收敛到用户意图');
  });

  console.log('[10e] 共享 LS 双标签（issue #145）：他页 POST 在飞时本页新写；广播后旧快照响应不得回滚，新写留待上行');
  await ok('B POST 旧快照在飞 → A 写新表 → B 成功广播 → A pull 保留新表并最终上行', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.favs': '["旧表"]' }; be.rev = 1;
    const shared = new FakeLS({ 'radio.favs': '["旧表"]' });
    const A = await mkTab({ hub, clock, be, ls: shared });
    const B = await mkTab({ hub, clock, be, ls: shared });
    const a0 = A.spy.n, b0 = B.spy.n;
    be.defer = true;
    const f = B.Store.flush(); await drain(); // B 的 POST 快照含旧表，响应挂起
    assert.strictEqual(be.posts().length, 1, 'B 旧快照 POST 已发出并在飞');
    assert.strictEqual(bodyData(be.posts()[0])['radio.favs'], '["旧表"]', '前置：B 携带的是 A 新写前快照');
    A.Store.set('radio.favs', '["新表"]'); // 共享镜像变新，尚未广播/落库
    assert.strictEqual(shared.getItem('radio.favs'), '["新表"]', 'A 新写进共享镜像');
    be.release(0, 'ok'); await f; await drain(); // B 落定旧快照 → 广播 → A pull（GET 读回旧表）
    assert.strictEqual(shared.getItem('radio.favs'), '["新表"]', 'POST 响应/广播 pull 后共享镜像不得回滚为新表→旧表');
    assert.strictEqual(A.Store.mem['radio.favs'], '["新表"]', 'A 内存基线保持新表');
    assert.strictEqual(A.spy.n, a0, 'A 未 apply 旧表，不触发重载');
    assert.strictEqual(B.spy.n, b0, 'B 未 apply 旧表，不触发重载');
    be.defer = false;
    clock.tick(300); await drain(); // A/B 至少一方重排的 debounce 上行新表
    assert.strictEqual(be.data['radio.favs'], '["新表"]', '新表最终落库（新写不是只保在镜像里）');
    assert.ok(be.posts().length >= 3, '旧快照之后确有新写 POST');
    assert.strictEqual(bodyData(be.posts()[be.posts().length - 1])['radio.favs'], '["新表"]', '最后一次上行携带新表');
    assert.strictEqual(B.Store.mem['radio.favs'], '["新表"]', 'B 经后续广播 pull 收敛新表');
  });
  await ok('本页旧 POST 成功时共享镜像已有新写 → 仍保持待推资格，debounce 补推最新快照', async () => {
    const hub = bcHub(), clock = new FakeClock(0), be = mkBackend();
    be.data = { 'radio.favs': '["旧表"]' }; be.rev = 1;
    const shared = new FakeLS({ 'radio.favs': '["旧表"]' });
    const A = await mkTab({ hub, clock, be, ls: shared });
    const B = await mkTab({ hub, clock, be, ls: shared });
    be.defer = true;
    A.Store.set('radio.favs', '["A 写"]');
    const f = A.Store.flush(); await drain(); // POST#0 携带 A 写，响应挂起
    B.Store.set('radio.favs', '["B 后写"]'); // B 改共享镜像 + B 自己的 debounce
    be.release(0, 'ok'); await f; await drain(); // A 旧快照成功：服务端 A 写、共享镜像 B 后写
    assert.strictEqual(be.data['radio.favs'], '["A 写"]', '前置：A 旧快照先完成');
    assert.strictEqual(shared.getItem('radio.favs'), '["B 后写"]', 'B 后写仍留在共享镜像');
    be.defer = false;
    clock.tick(300); await drain();
    assert.strictEqual(be.data['radio.favs'], '["B 后写"]', 'A 成功终态不得把 B 后写当作已收敛而丢掉');
  });
  await ok('本地未确认新写与服务端已同值 → pull 收敛基线，不重复补推', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["旧表"]' }; be.rev = 1;
    const t = await mkTab({ be });
    t.Store.set('radio.favs', '["新表"]');
    be.data = { 'radio.favs': '["新表"]' }; be.rev = 2; // 他端先落库了同值
    await t.Store.pull(); await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["新表"]', '同值收敛保留新表');
    assert.strictEqual(be.posts().length, 0, '已同值无需补推');
    t.clock.tick(300); await drain();
    assert.strictEqual(be.posts().length, 0, 'debounce 已消化，不重复 POST');
  });

  console.log('[11] apply 键级合并：缺键保留 / 覆盖 / 仅 baselineProg 变化不触发（AIbot P3-3）');
  await ok('后端缺键 → 本地保留绝不 removeItem（多浏览器首次迁移窗口保护，store.js:70）', async () => {
    const t = await mkTab({ noBoot: true, lsSeed: { 'radio.favs': '["x"]' } });
    const changed = t.Store.apply({ 'radio.vol': '7' });
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["x"]', '后端缺键必须保留本地');
    assert.strictEqual(t.sb.localStorage.getItem('radio.vol'), '7', '后端有键必须写入');
    assert.strictEqual(changed, true, '有变化返回 true');
    assert.strictEqual(t.spy.n, 1, 'vol 变化触发一次');
  });
  await ok('后端有键且值不同 → 覆盖；值同键不入 diff（恰触发一次）', async () => {
    const t = await mkTab({ noBoot: true, lsSeed: { 'radio.favs': '["x"]', 'radio.vol': '5' } });
    const changed = t.Store.apply({ 'radio.favs': '["y"]', 'radio.vol': '5' });
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["y"]', '值不同必须覆盖');
    assert.strictEqual(changed, true, 'favs 变化 → changed');
    assert.strictEqual(t.spy.n, 1, '恰触发一次（值同的 vol 不入 diff）');
  });
  await ok('仅 radio.baselineProg 变化 → 落盘但不触发 applyServerStore（P3-3 防基线期整表重渲）', async () => {
    const t = await mkTab({ noBoot: true, lsSeed: { 'radio.baselineProg': '50' } });
    const changed = t.Store.apply({ 'radio.baselineProg': '80' });
    assert.strictEqual(t.sb.localStorage.getItem('radio.baselineProg'), '80', '进度值必须落盘');
    assert.strictEqual(changed, true, 'changed 为真（有写入）');
    assert.strictEqual(t.spy.n, 0, '仅 baselineProg 变化不得触发内存重载（store.js:73）');
  });
  await ok('混合 diff（baselineProg + 其余键）→ 触发一次', async () => {
    const t = await mkTab({ noBoot: true, lsSeed: { 'radio.baselineProg': '50', 'radio.vol': '1' } });
    t.Store.apply({ 'radio.baselineProg': '90', 'radio.vol': '2' });
    assert.strictEqual(t.spy.n, 1, 'diff 含非 baselineProg 键必须触发一次');
  });
  await ok('白名单外键忽略；null 值键保留本地不删（删除语义靠值表达）', async () => {
    const t = await mkTab({ noBoot: true, lsSeed: { 'radio.vol': '5', 'radio.favs': '["x"]' } });
    const changed = t.Store.apply({ 'radio.logos': 'x', 'radio.favs': null, 'radio.vol': '5' });
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["x"]', 'null 值 = 后端未见过的键，保留本地（绝不 removeItem）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.logos'), null, '白名单外键不得写入');
    assert.strictEqual(changed, false, '全无变化');
    assert.strictEqual(t.spy.n, 0, '不触发');
  });

  console.log('[12] 服务端 rev 只存不比：客户端不做 rev 仲裁');
  await ok('客户端预置大 rev → flush 照发照收收敛响应值；pull 后 rev 跟随 GET', async () => {
    const be = mkBackend(); be.data = { 'radio.vol': '1' }; be.rev = 2;
    const t = await mkTab({ be });
    assert.strictEqual(t.Store.rev, 2, 'boot 后 rev = 服务端 rev');
    t.Store.rev = 99999; // 人为抬高：若客户端比较 rev 必然拒绝低号响应
    t.Store.set('radio.vol', '77');
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 1, 'rev 不参与仲裁：照常推送');
    assert.strictEqual(t.Store.rev, 3, 'rev 收敛为响应值（只存不比，store.js:83）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '照常清 dirty');
    be.rev = 42;
    await t.Store.pull(); await drain();
    assert.strictEqual(t.Store.rev, 42, 'pull 后 rev 跟随 GET 响应（store.js:95）');
  });

  console.log('[13] 首次迁移：后端空 + 本地有镜像 → boot 静默 flush 推上去（老用户无感）');
  await ok('迁移：boot 推快照落库、清 dirty、不触发 applyServerStore', async () => {
    const be = mkBackend(); // data 空 rev 0
    const t = await mkTab({ be, lsSeed: { 'radio.favs': '["a"]', 'radio.vol': '30' } });
    assert.strictEqual(t.Store.mode, 'server', '空库也算 server 模式（后续 flush 生效）');
    assert.strictEqual(t.be.posts().length, 1, '本地有镜像必须静默迁移 flush（store.js:50）');
    assert.strictEqual(be.data['radio.favs'], '["a"]', '镜像键落库');
    assert.strictEqual(be.data['radio.vol'], '30', '镜像键落库');
    assert.strictEqual(t.spy.n, 0, '迁移路径不 apply（不重渲首屏）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '迁移成功清 dirty');
  });
  await ok('后端空 + 本地空 → 不发迁移 POST，待命 server 模式', async () => {
    const t = await mkTab({});
    assert.strictEqual(t.Store.mode, 'server', '仍进 server 模式');
    assert.strictEqual(t.be.posts().length, 0, '无镜像不得发迁移 POST');
  });

  console.log('[14] 空覆盖门（issue #42）：空库开局页不得以全空快照整库覆盖他端写入');
  await ok('核心面：空库开局页在他页写入后 unload flush → 零 POST + 改走 pull 对账（他端数据拉回镜像）', async () => {
    const be = mkBackend(); // 空库开局（本页 boot 见空 data）
    const t = await mkTab({ be });
    assert.strictEqual(t.Store.sawData, false, '空库开局 sawData 应为 false');
    be.data = { 'radio.favs': '["他页"]', 'radio.theme': 'dark' }; be.rev = 5; // 此后他页写入后端（本页无 BC 通道/未感知）
    t.sb._winEv.beforeunload.forEach(fn => fn()); // unload 触发 flush(true)（debounce 规则③）
    await drain();
    assert.strictEqual(t.be.posts().length, 0, '全空快照 + 未见过非空数据：必须拦下不发 POST（wipe 面，issue #42 核心）');
    assert.strictEqual(be.data['radio.favs'], '["他页"]', '后端数据原样（未被空快照覆盖）');
    const gets = t.be.calls.filter(c => c.m === 'GET');
    assert.ok(gets.length >= 1, '拦下后必须改走 pull 对账先行（issue #42 A：不发推、先对账）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["他页"]', '对账把他页数据拉回本页镜像（收敛）');
    assert.strictEqual(t.Store.sawData, true, 'pull apply 非空数据后 sawData 置位（此后本页恢复正常推送资格）');
  });
  await ok('核心面·后台自动写键：空库开局页被新鲜度提醒自动写入 radio.syncFreshness（无用户操作）→ 仅含提示态键的快照不直推：先对账合并他端数据再推合并快照（nightly multi-tab [SD]/SB1 面）', async () => {
    const be = mkBackend(); // 空库开局
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 7, lastPromptAt: 1 })); // sync.js scheduleFreshness 开机后台自动写——修复前快照「字面非空」直推击穿服务端 409 门
    be.data = { 'radio.favs': '["他页"]', 'radio.theme': 'dark' }; be.rev = 5; // 他页写入（本页无 BC 通道/未感知）
    t.sb._winEv.beforeunload.forEach(fn => fn());
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '对账后推送一次合并快照（先 GET 对账而非直推；提示键仍上行）');
    const gets = t.be.calls.filter(c => c.m === 'GET'), g = gets[gets.length - 1];
    assert.ok(gets.length >= 2 && t.be.calls.indexOf(g) < t.be.calls.indexOf(t.be.posts()[0]), 'POST 前必须先 GET 对账（防 wipe 优先于推提示键）');
    assert.ok(g.keepalive, '卸载态对账 GET 亦 keepalive（页将亡仍尽力对账）');
    const pushed = bodyData(t.be.posts()[0]);
    assert.strictEqual(pushed['radio.favs'], '["他页"]', '合并快照携带他端数据（不以仅提示态快照整库覆盖——[SD]/SB1 失败面）');
    assert.strictEqual(pushed['radio.theme'], 'dark', '他端 theme 同样汇合');
    assert.ok(pushed['radio.syncFreshness'], '提示态键随合并快照上行（对账不丢本机状态）');
    assert.strictEqual(be.data['radio.favs'], '["他页"]', '后端他端数据原样（未被击穿）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["他页"]', '对账把他页数据拉回本页镜像（收敛）');
    assert.strictEqual(t.Store.sawData, true, 'apply 非空数据后 sawData 置位');
    t.Store.set('radio.theme', 'light'); await t.Store.flush(); await drain(); // 此后正常写 → 推送照常
    assert.strictEqual(t.be.posts().length, 2, '对账后推送照常（无卡态）');
    assert.strictEqual(bodyData(t.be.posts()[1])['radio.theme'], 'light', '后续写入落库');
  });
  await ok('放行面·仅提示态快照 + 服务端空库：空库开局页用户写入提示态键（面板关闭提醒）→ 对账 GET 见空库 → 直接 POST，关闭状态落服务端（pr-smoke R4 面）', async () => {
    const be = mkBackend(); // 空库开局
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, disabled: false, lastPromptAt: 1 })); // 开机自动写
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, disabled: true, lastPromptAt: 1 })); // app.js 面板 fs.onchange：用户选「关闭」
    t.sb._winEv.beforeunload.forEach(fn => fn()); // unload flush（sawData 仍 false）
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '服务端空：无可覆盖，仅提示态快照必须上行（否则关闭提醒换浏览器即丢）');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).disabled, true, '关闭状态落库服务端');
    assert.strictEqual(t.Store.sawData, false, '服务端空时对账不置 sawData（仍未见过非空数据）');
  });
  await ok('PR#141 P1：空库开局页用户点「稍后」（sync.js onDismiss 写提示态键）后他端才写入 → unload 不得以仅提示态快照清库：对账合并后推，他端 favs/theme 原样', async () => {
    const be = mkBackend(); // 空库开局
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, dismissedUntil: 1797748735365, lastPromptAt: 0 })); // 用户点「稍后」
    be.data = { 'radio.favs': '["他端"]', 'radio.theme': 'dark' }; be.rev = 2; // 此后他端写入（本页未感知）
    t.sb._winEv.beforeunload.forEach(fn => fn());
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '对账后推一次合并快照');
    assert.strictEqual(be.data['radio.favs'], '["他端"]', '他端 favs 未被 wipe（按写者放行会整库抹掉——AIbot 实证面）');
    assert.strictEqual(be.data['radio.theme'], 'dark', '他端 theme 未被 wipe');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).dismissedUntil, 1797748735365, '用户的「稍后」随合并快照上行');
    assert.strictEqual(t.Store.sawData, true, '对账 apply 后 sawData 置位');
  });
  await ok('对账合并不以服务端旧提示值回滚本地新写：服务端带陈旧 syncFreshness → 本地「关闭提醒」值胜出并上行', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, disabled: true, lastPromptAt: 0 })); // 本地新写（用户关闭提醒）
    be.data = { 'radio.favs': '["他端"]', 'radio.syncFreshness': JSON.stringify({ reminderDays: 7, disabled: false, lastPromptAt: 99 }) }; be.rev = 3; // 服务端：他端数据 + 陈旧提示值
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 1, '对账后推合并快照');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).disabled, true, '本地新提示值上行（apply 的「后端为准」不覆盖待上行的提示键）');
    assert.strictEqual(be.data['radio.favs'], '["他端"]', '服务端用户数据键汇合');
    assert.strictEqual(JSON.parse(t.sb.localStorage.getItem('radio.syncFreshness')).disabled, true, '本地镜像提示值未被回滚');
  });
  await ok('对账 GET 失败 → 不盲推、不置 dirty（避免 boot「dirty 先重推」以陈旧快照覆盖）；下次 flush 重试成功', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, lastPromptAt: 1 }));
    be.data = { 'radio.favs': '["他端"]' }; be.rev = 1; be.rejectGet = true; // 对账不可达
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 0, '对账失败不得盲推（防 wipe 优先）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '不置 dirty（置了会走 boot「先重推后对账」分支）');
    assert.ok(t.sb.localStorage.getItem('radio.syncFreshness'), '提示键留镜像待重试');
    be.rejectGet = false;
    await t.Store.flush(); await drain(); // 下次 flush（boot/任意写触发）重试
    assert.strictEqual(t.be.posts().length, 1, '重试推合并快照');
    assert.strictEqual(bodyData(t.be.posts()[0])['radio.favs'], '["他端"]', '合并后不 wipe');
  });
  await ok('PR#141 P2：仅提示态快照 POST 失败置 dirty → 刷新后（sawData 归零）boot 走对账重推：提示键落库、dirty 清（不再卡死）', async () => {
    const be = mkBackend(); // 服务端空
    const ls = new FakeLS();
    const t = await mkTab({ be, ls });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, disabled: true })); // 用户关闭提醒
    be.failPost = true;
    await t.Store.flush(); await drain(); // POST 失败
    assert.strictEqual(ls.getItem('radio.storeDirty'), '1', '失败置 dirty');
    be.failPost = false;
    const t2 = await mkTab({ be, ls }); // 同 FakeLS 重载 = 新页面（sawData/mem 归零）
    assert.strictEqual(t2.Store.sawData, false, '服务端仍空：新页 sawData=false');
    assert.strictEqual(be.posts().length, 2, 'boot 对脏页走 flush → 仅提示态快照对账路径重推');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).disabled, true, '提示键最终落库');
    assert.strictEqual(ls.getItem('radio.storeDirty'), null, '重推成功清 dirty（旧实现拦下后因 dirty 跳过 pull、永久残留）');
  });
  await ok('sawData 判据 = 服务端承载用户数据键：服务端仅含提示态键 → boot 不置 sawData；本地空 → 只收服务端提示键、不 POST', async () => {
    const be = mkBackend(); be.data = { 'radio.syncFreshness': JSON.stringify({ reminderDays: 14, disabled: true }) }; be.rev = 3; // 他端经对账路径推上的提示键
    const t = await mkTab({ be });
    assert.strictEqual(t.Store.sawData, false, '仅提示态键的服务端库不是「见过数据」（否则空库页凭一次提示态 POST 即获整库覆盖资格）');
    assert.strictEqual(t.be.posts().length, 0, '本地空：无东西可推');
    assert.strictEqual(JSON.parse(t.sb.localStorage.getItem('radio.syncFreshness')).disabled, true, '服务端提示键仍以后端为准收下（关闭提醒偏好跨端同步）');
    assert.strictEqual(t.Store.rev, 3, 'rev 跟随 GET');
  });
  await ok('goto→reload 序列（multi-tab [SD] 实测回归面）：空库页提示态 POST 落库 → 刷新后 sawData 仍 false → 他端写入后 unload 走对账合并、不 wipe', async () => {
    const be = mkBackend();
    const ls = new FakeLS();
    const t1 = await mkTab({ be, ls }); // 空库 boot
    t1.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, lastPromptAt: 1 })); // 开机后台写
    await t1.Store.flush(); await drain(); // 对账 → 服务端空 → 直推：服务端变为仅含提示态键
    assert.deepStrictEqual(Object.keys(be.data), ['radio.syncFreshness'], '服务端现在仅含提示态键（字面非空）');
    const t2 = await mkTab({ be, ls }); // 同 LS 重载 = 第二次 boot
    assert.strictEqual(t2.Store.sawData, false, '第二次 boot 见仅提示态键的服务端库：sawData 必须仍为 false（曾为 true → [SD] 以提示态快照整库覆盖）');
    be.data = { 'radio.favs': '["他端"]', 'radio.theme': 'dark', 'radio.syncFreshness': be.data['radio.syncFreshness'] }; be.rev = 9; // 他端写入
    t2.sb._winEv.beforeunload.forEach(fn => fn()); await drain(); // [SD] reload 的 unload flush
    assert.strictEqual(be.data['radio.favs'], '["他端"]', '他端 favs 未被 wipe');
    assert.strictEqual(be.data['radio.theme'], 'dark', '他端 theme 未被 wipe');
    assert.ok(t2.sb.localStorage.getItem('radio.favs'), '对账把他端数据拉回镜像');
    assert.strictEqual(t2.Store.sawData, true, '对账 apply 承载用户数据键的服务端数据后 sawData 置位');
  });
  await ok('服务端仅提示态键 + 本地有提示键（不同值）→ boot 走 flush → 对账见无用户数据可覆盖 → 本地新写直推（本地胜）', async () => {
    const be = mkBackend(); be.data = { 'radio.syncFreshness': JSON.stringify({ reminderDays: 7, disabled: false }) }; be.rev = 2;
    const t = await mkTab({ be, lsSeed: { 'radio.syncFreshness': JSON.stringify({ reminderDays: 14, disabled: true }) } }); // 本地上一会话写失败遗留的新写
    assert.strictEqual(t.be.posts().length, 1, 'boot 对本地提示态镜像走对账路径推送');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).disabled, true, '本地提示态新写上行（服务端仅提示态 → 不以旧值回滚本地）');
    assert.strictEqual(t.Store.sawData, false, '全程未见用户数据键：sawData 保持 false');
  });
  await ok('二轮 P1：仅提示态快照 POST 失败置 dirty → 他端写入 favs/theme → 刷新：boot 的 dirty 分支先合并服务端键再推，不清库、本地提示键仍上行', async () => {
    const be = mkBackend();
    const ls = new FakeLS();
    const t = await mkTab({ be, ls });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, disabled: true })); // 用户关闭提醒
    be.failPost = true; await t.Store.flush(); await drain(); // POST 失败
    assert.strictEqual(ls.getItem('radio.storeDirty'), '1', '前置：失败置 dirty');
    be.failPost = false;
    be.data = { 'radio.favs': '["他端"]', 'radio.theme': 'dark', 'radio.syncFreshness': JSON.stringify({ reminderDays: 7, disabled: false }) }; be.rev = 4; // 他端写入（含陈旧提示值）
    const t2 = await mkTab({ be, ls }); // 刷新：boot 见服务端承载用户数据 → sawData → dirty
    assert.strictEqual(be.data['radio.favs'], '["他端"]', '他端 favs 未被 dirty 重推的仅提示态快照抹掉（sawData 已置位、门不拦——必须在 boot 先合并）');
    assert.strictEqual(be.data['radio.theme'], 'dark', '他端 theme 未被抹掉');
    assert.strictEqual(JSON.parse(be.data['radio.syncFreshness']).disabled, true, '本地待推的提示键随合并快照上行（不被服务端陈旧提示值回滚）');
    assert.strictEqual(t2.sb.localStorage.getItem('radio.favs'), '["他端"]', '服务端键汇入本地镜像');
    assert.strictEqual(ls.getItem('radio.storeDirty'), null, '合并重推成功清 dirty');
    assert.strictEqual(t2.spy.n, 1, '合并路径 apply 一次（内存重载）');
  });
  await ok('二轮 P2：对账 GET 挂起期间用户新增收藏 → 响应返回后不得回滚该收藏，POST 携带新收藏 + 服务端其余键', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, lastPromptAt: 1 }));
    be.data = { 'radio.favs': '["他端旧表"]', 'radio.theme': 'dark' }; be.rev = 3; // 他端已写
    be.deferGet = true;
    const f = t.Store.flush(); await drain(); // 对账 GET 挂起
    assert.strictEqual(be._getWaiters.length, 1, '前置：对账 GET 已发出并挂起');
    t.Store.set('radio.favs', '["本页新增"]'); // 对账等待期间用户新增收藏
    be.releaseGet(0); await f; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["本页新增"]', '等待期间的本地写不得被迟到响应回滚');
    assert.strictEqual(t.sb.localStorage.getItem('radio.theme'), 'dark', '未在等待期间改动的服务端键照常汇入');
    assert.strictEqual(be.data['radio.favs'], '["本页新增"]', 'POST 固化的是新收藏（不是旧表）');
    assert.strictEqual(be.data['radio.theme'], 'dark', '服务端其余键随合并快照保留');
    assert.strictEqual(t.Store.sawData, true, '合并后 sawData 置位');
  });
  await ok('对账路径同样走单飞：在飞期间新 flush 只挂尾随，落定后补发读最新内存', async () => {
    const be = mkBackend(); be.defer = true;
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 14, lastPromptAt: 1 }));
    const f1 = t.Store.flush(); await drain(); // 对账 GET → POST#0 挂起（reminderDays=14）
    assert.strictEqual(be.posts().length, 1, '对账后 POST 已出');
    t.Store.set('radio.syncFreshness', JSON.stringify({ reminderDays: 7, lastPromptAt: 1 })); // 在飞期间再写
    const f2 = t.Store.flush(); await drain();
    assert.strictEqual(be.posts().length, 1, '在飞期间不并发第二发（对账链路同样受单飞护栏）');
    be.release(0, 'ok'); await drain();
    assert.strictEqual(be.posts().length, 2, '尾随补发');
    assert.strictEqual(JSON.parse(bodyData(be.posts()[1])['radio.syncFreshness']).reminderDays, 7, '补发读当前内存');
    be.release(1, 'ok'); await f1; await f2; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '全部成功清 dirty');
  });
  await ok('放行面：提示态键 + 任一用户数据键 → 快照承载用户状态，照常 POST（门不误伤）', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    t.Store.set('radio.syncFreshness', '{}'); t.Store.set('radio.vol', '40');
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 1, '含用户数据键的快照不拦');
    assert.strictEqual(be.data['radio.vol'], '40', '写入落库');
  });
  await ok('放行面①：空库开局页自己写过键 → 快照非空 → flush 照常 POST（正常 LWW 不受门影响）', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    t.Store.set('radio.vol', '55'); // 本页写（快照不再全空）
    t.sb._winEv.beforeunload.forEach(fn => fn());
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '非空快照必须照常推送');
    assert.strictEqual(be.data['radio.vol'], '55', '本页写入落库');
  });
  await ok('放行面②：本页 apply 过非空服务端数据（sawData）→ 即使镜像被清空也不拦（防「合法清空态」误伤）', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["sv"]' }; be.rev = 3; // 开局后端已非空（第二实例晚开 = 常态）
    const t = await mkTab({ be });
    assert.strictEqual(t.Store.sawData, true, 'boot 见非空数据即置 sawData');
    t.Store.KEYS.forEach(k => t.sb.localStorage.removeItem(k)); // 模拟极端清空（业务无删键路径，防未来误拦）
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 1, 'sawData 页的全空快照不拦（该页见过数据，全空是其自身明确状态）');
    assert.deepStrictEqual(be.data, {}, 'POST 照常全量覆盖（LWW 语义保持）');
  });
  await ok('放行面③：合法删除零回归——收藏清空（空数组值）快照照常 POST，键在值空不是全空', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["a"]', 'radio.vol': '30' }; be.rev = 2;
    const t = await mkTab({ be });
    t.Store.set('radio.favs', '[]'); // 业务唯一删除语义：值表达（非删键）
    t.sb._winEv.beforeunload.forEach(fn => fn());
    await drain();
    assert.strictEqual(t.be.posts().length, 1, '空数组值快照必须照常推送（门只看键全缺，不看值空）');
    assert.strictEqual(be.data['radio.favs'], '[]', '收藏清空落库（合法删除）');
    assert.strictEqual(be.data['radio.vol'], '30', '同快照其余键随行');
  });
  await ok('门后自愈：被拦页对账拉回数据后再写 → flush 恢复正常推送（无死锁/无卡态）', async () => {
    const be = mkBackend();
    const t = await mkTab({ be });
    be.data = { 'radio.favs': '["x"]' }; be.rev = 1;
    t.sb._winEv.beforeunload.forEach(fn => fn()); // 拦 + pull 对账
    await drain();
    t.Store.set('radio.theme', 'light'); // 本页此后正常写
    await t.Store.flush(); await drain();
    assert.strictEqual(t.be.posts().length, 1, '对账后（sawData=true、快照非空）推送恢复正常');
    assert.strictEqual(be.data['radio.theme'], 'light', '写入落库');
    assert.strictEqual(be.data['radio.favs'], '["x"]', '拉回的他页数据随本页快照汇合（缺键保留语义）');
  });

  console.log('[15] flush 单飞串行 + 尾随重推（review#37 P1-4：乱序响应不得清掉新改动的 dirty 资格）');
  await ok('在飞期间新 flush 只挂尾随：POST 不并发，补发读最新内存', async () => {
    const be = mkBackend(); be.defer = true;
    const t = await mkTab({ be });
    t.Store.set('radio.vol', '1');
    const f1 = t.Store.flush(); await drain(); // POST#0 挂起（携带 vol=1）
    assert.strictEqual(be.posts().length, 1, '第一发已出');
    t.Store.set('radio.vol', '2');
    const f2 = t.Store.flush(); await drain(); // 单飞：挂尾随，不发第二发
    assert.strictEqual(be.posts().length, 1, '在飞期间不得并发第二发（乱序窗口结构性消除）');
    be.release(0, 'ok'); await drain();
    assert.strictEqual(be.posts().length, 2, '尾随补发自动触发');
    assert.strictEqual(bodyData(be.posts()[1])['radio.vol'], '2', '补发读当前内存（规则①）');
    be.release(1, 'ok');
    await f1; await f2; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '全部成功清 dirty');
    assert.strictEqual(be.data['radio.vol'], '2', '服务端收敛最新值');
  });
  await ok('旧快照失败置 dirty → 尾随新快照成功才清：dirty 资格不被旧终态清掉', async () => {
    const be = mkBackend(); be.defer = true;
    const t = await mkTab({ be });
    t.Store.set('radio.vol', '1');
    const f1 = t.Store.flush(); await drain(); // POST#0（旧快照 vol=1）挂起
    t.Store.set('radio.vol', '2');
    const f2 = t.Store.flush(); await drain(); // 尾随（将携新快照 vol=2）
    be.release(0, 'fail'); await drain(); // 旧快照失败：dirty=true + 尾随补发触发
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), '1', '失败置 dirty');
    assert.strictEqual(be.posts().length, 2, '尾随已发（vol=2）');
    be.release(1, 'ok'); // 新快照成功——此时才清 dirty（旧终态不得越过新快照清 dirty）
    await f1; await f2; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '最新快照成功 → dirty 清');
    assert.strictEqual(be.data['radio.vol'], '2', '服务端为最新值（本地不失去重推资格）');
  });
  await ok('keepalive（unload）旁路直发：在飞时也不排队（页将亡，排队=确定丢写）', async () => {
    const be = mkBackend(); be.defer = true;
    const t = await mkTab({ be });
    t.Store.set('radio.vol', '1');
    const f1 = t.Store.flush(); await drain();
    t.Store.set('radio.vol', '2');
    t.sb._winEv.beforeunload.forEach(fn => fn()); // unload flush(true)
    await drain();
    assert.strictEqual(be.posts().length, 2, 'keepalive 必须并行直发，不等在飞 POST');
    assert.ok(be.posts()[1].keepalive, 'unload 侧 keepalive=true');
    assert.strictEqual(bodyData(be.posts()[1])['radio.vol'], '2', '携带最新内存');
    be.release(0, 'ok'); be.release(1, 'ok');
    await f1; await drain();
  });

  console.log('[16] 服务端 409 empty-overwrite 兼容 + keepalive 并发乱序边界（review#37 增量 / review#43）');
  await ok('409 code=empty-overwrite → 不置 dirty、清 dirty、改走 pull 对账（防「boot dirty→flush→409」永久重试死锁）', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["sv"]', 'radio.vol': '7' }; be.rev = 2; be.defer = true;
    const t = await mkTab({ be }); // boot 见非空（sawData=true，之后镜像清空也不受客户端门拦）
    assert.strictEqual(t.Store.sawData, true);
    t.Store.KEYS.forEach(k => t.sb.localStorage.removeItem(k)); // 极端清空 → 快照全空（[14] 放行面②同款：sawData 页不拦）
    const f = t.Store.flush(); await drain(); // POST#0（空快照）挂起
    const gets0 = t.be.calls.filter(c => c.m === 'GET').length;
    be.release(0, 'empty409'); await drain(); // 服务端回 409 empty-overwrite（race/旧客户端可达成）
    await f; await drain();
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '409 不是失败期写：必须清 dirty（否则 boot→flush→409 死锁）');
    assert.strictEqual(t.be.calls.filter(c => c.m === 'GET').length, gets0 + 1, '409 后必须改走 pull 对账（服务端为准收敛）');
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["sv"]', 'pull 把服务端数据拉回镜像（收敛完成）');
    assert.strictEqual(t.Store.rev, 2, 'rev 由 GET 响应随行');
  });
  await ok('409 响应在飞期间本地新写 → pull 保留新写并重排上行，不被空快照基线误判为已收敛', async () => {
    const be = mkBackend(); be.data = { 'radio.favs': '["sv"]' }; be.rev = 2; be.defer = true;
    const t = await mkTab({ be });
    t.Store.KEYS.forEach(k => t.sb.localStorage.removeItem(k));
    const f = t.Store.flush(); await drain(); // 空快照 POST 已发出、409 未回
    t.Store.set('radio.favs', '["新写"]'); // 等待 409 期间的新写
    be.release(0, 'empty409'); await f; await drain(); // pull 读回服务端旧值
    assert.strictEqual(t.sb.localStorage.getItem('radio.favs'), '["新写"]', '409 的 pull 不得回滚等待期间的新写');
    assert.strictEqual(be.data['radio.favs'], '["sv"]', '前置：服务端仍是旧值');
    be.defer = false;
    t.clock.tick(300); await drain();
    assert.strictEqual(be.data['radio.favs'], '["新写"]', '重排的 debounce 把新写补推落库');
  });
  await ok('keepalive 与在飞 POST 乱序完成：旧快照暂时覆盖后，debounce 补推当前值恢复最新意图', async () => {
    const be = mkBackend(); be.defer = true;
    const t = await mkTab({ be });
    t.Store.set('radio.vol', '1');
    const f1 = t.Store.flush(); await drain(); // POST#0（旧快照 vol=1，普通单飞在飞）
    t.Store.set('radio.vol', '2');
    t.sb._winEv.beforeunload.forEach(fn => fn()); // unload flush(true) → POST#1（新快照 vol=2）旁路直发
    await drain();
    assert.strictEqual(be.posts().length, 2, 'keepalive 旁路直发（不排队，页将亡）');
    be.release(1, 'ok'); await drain(); // 新快照先完成（vol=2 落库）
    assert.strictEqual(be.data['radio.vol'], '2');
    be.release(0, 'ok'); await f1; await drain(); // 旧快照后完成（暂时覆盖为 vol=1）
    assert.strictEqual(be.data['radio.vol'], '1', '旧快照最后完成会暂时覆盖服务端');
    assert.strictEqual(t.sb.localStorage.getItem('radio.storeDirty'), null, '两次成功终态：dirty 收敛（不悬挂重试资格）');
    be.defer = false;
    t.clock.tick(300); await drain(); // 旧快照成功只确认旧值，当前 vol=2 相对 base 仍待推
    assert.strictEqual(be.posts().length, 3, '补推当前内存快照一次');
    assert.strictEqual(be.data['radio.vol'], '2', '最终收敛到最新内存值，不是「最后完成者胜」');
  });

  console.log(`\n${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('store 测试异常：', e); process.exit(1); });
