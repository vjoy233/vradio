/* VRadio 存储收敛层 —— radio.* 持久键的唯一读写出口（方案二/grill R1-R4 拍板，docs/plan-health-and-storage.md）。
   http 形态下 data/store.json（服务端 /api/store）为主源、localStorage 永远留镜像；file:// 或后端不可用时
   纯 localStorage（行为与旧版完全一致）。对账语义：后端永远为准 + dirty（后端写失败标记，**持久化在
   localStorage 的 radio.storeDirty**——AIbot P1-2：内存标记跨会话即丢，会让失败期改动被「后端为准」回滚）
   时先重推镜像再对账；rev 由服务端唯一发号（POST 成功分配），客户端只存不比——仲裁实质是「后端为准 +
   dirty 重推」，并发退化为显式 last-write-wins（后同步者胜）。多标签经 BroadcastChannel 'store' 重拉
   （与播放互斥 'on' 同通道；debounce 三规则：flush 时读当前内存/收消息保留未确认新写并重排 debounce/beforeunload+visibilitychange flush；
   issue #144/#145：pull 以「最近服务端对齐基线 base + GET 前快照 snap」三路合并，GET 等待窗口、他页 POST 快照到广播之间、
   本页 POST 在飞时收到广播的本地新写都不被迟到响应回滚，合并后仍有未确认新写则重新排期上行）。
   review#37 双修：①apply 重载判定比对本页内存基线 mem（同源标签共享 localStorage，镜像一致 ≠ 内存一致，
   否则他页改动永远不进本页 App）；②flush 单飞串行 + 尾随重推（乱序响应下「旧快照迟到成功」不得清掉
   新改动的 dirty 资格；keepalive 卸载态例外直发）。

   ⚠ 白名单契约：新增任何 radio.* 持久键必须同步扩本文件 KEYS 与 server.js 的 STORE_KEYS——
   后端只收白名单键，漏扩的表现是换浏览器丢该键（localStorage 镜像仍在，本机无感）。
   例外：radio.logos（台标缓存，可重建不入主源）、radio.storeDirty（本层自身状态）。 */

const Store = {
  mode: 'local',  // 'local'（file:// 或后端失败降级，镜像即全部）| 'server'
  readFailed: false, // HTTP 主源读取失败后的 local 降级；后续写入仍须保留 dirty 重推资格
  rev: 0,         // lastServerRev（服务端发号；调试/可观测用，不参与仲裁比较）
  sawData: false, // 本页见过非空服务端数据（boot/apply 置位，内存标志跨会话不持久——reload 后重新对账重建）
  pend: 0, bc: null,
  base: null,     // 本页最近与服务端对齐的键值基线（干净 boot apply / POST 成功时更新）：与当前镜像不一致 = 未确认上行的本地新写
                  // （含共享 localStorage 里他页尚未推完的新写），旧 GET 响应不得用它覆盖（issue #145）
  mem: null,      // 本页内存基线（KEYS → 本页 App 已见值）：同源多标签共享 localStorage，他页写镜像后本页
                  // 镜像「看起来已一致」，但 App 内存还是旧态——apply 的重载判定必须比对实例基线而非共享镜像（review#37 P1-2）
  inflight: false, trailing: false, // flush 单飞串行 + 尾随重推（review#37 P1-4，见 flush 注释）
  KEYS: ['radio.favs', 'radio.recents', 'radio.health', 'radio.cfg', 'radio.songs', 'radio.volperst', 'radio.srcmem2',
    'radio.vol', 'radio.view', 'radio.showdead', 'radio.theme', 'radio.baseline', 'radio.baselineProg', 'radio.syncFreshness'],
  // 空覆盖门的「提示态」键：只含本机提示时序/偏好、不承载可覆盖他端的用户数据（sync.js scheduleFreshness 的新鲜度
  // 提醒：开机后台自动写 lastPromptAt，用户点「稍后」/面板关闭提醒也写同一键）。快照仅含这些键且本页从未见过承载
  // 用户数据键的服务端数据时，不得直接全量 POST——服务端 409 门只拦字面全空，会接受并抹掉他端 favs/theme
  // （nightly multi-tab [SD]/SB1 回归先例；PR#141 review P1：按写者放行「用户写过提示键」同样会 wipe）。flush 对该态
  // 改走「先 GET 对账合并再推」（见 flush / _reconcileHint），按快照**内容**判定、不区分写者；服务端仅含提示态键的
  // 库同样不构成 sawData（见 carries）。
  // ⚠ 新增「开机自动写」的 radio.* 键须同步登记此处，否则空库开局页会以它为唯一键的快照直推
  HINT_KEYS: ['radio.syncFreshness'],

  get dirty() { return localStorage.getItem('radio.storeDirty') === '1'; }, // 持久化标记（非白名单元键，原生读写防自触发推送）
  set dirty(v) { try { v ? localStorage.setItem('radio.storeDirty', '1') : localStorage.removeItem('radio.storeDirty'); } catch (_) {} },

  init() { // App.boot 首行调用（Player.init 读记忆之前）
    this.mem = this.snapshot(); // 内存基线 = 本页开局镜像（App 首屏即从镜像渲染）
    this.base = this.snapshot(); // 初始对齐基线；干净 boot apply 后重取，dirty/POST 成功时由 _postSnapshot 更新
    try {
      this.bc = new BroadcastChannel('vradio');
      this.bc.onmessage = e => { if (e.data === 'store') this.pull(); }; // 他页已推送：重拉后端（本地未确认新写保留并延后上行，见 pull）
    } catch (_) { this.bc = null; }
    // 规则③：关页/切后台前同步 flush——300ms debounce 窗口内的改动不随关页丢失（keepalive 请求可穿 unload；
    // 注意 keepalive body 有 64KB 规范上限，大 payload 可能失败——失败置 dirty，下次 boot 重推兜底，best-effort）
    const fl = () => this.flush(true);
    addEventListener('beforeunload', fl);
    document.addEventListener('visibilitychange', () => { if (document.hidden) fl(); });
  },

  get(k) { return localStorage.getItem(k); },
  set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} if (this.mem) this.mem[k] = v; this.schedule(); },
  remove(k) { try { localStorage.removeItem(k); } catch (_) {} if (this.mem) delete this.mem[k]; this.schedule(); },
  schedule() {
    if (this.mode === 'local' && this.readFailed) this.dirty = true; // 不等 debounce/POST，关页与重载也能保住失败期改动
    clearTimeout(this.pend); this.pend = setTimeout(() => this.flush(), 300);
  }, // 写放大护栏：音量条拖动等连续写攒批

  snapshot() { const o = {}; for (const k of this.KEYS) { const v = localStorage.getItem(k); if (v != null) o[k] = v; } return o; },
  // 快照/服务端 data 是否「承载用户数据键」= 含任一非提示态键。空覆盖门与 sawData 的统一判据：仅提示态键（HINT_KEYS）
  // 的集合视同全空——它不是可被 wipe 的用户数据，也不能授予本页推送资格（服务端仅含提示态键时 boot 不得置 sawData，
  // 否则 goto→reload 这类序列会让空库页凭一次提示态 POST 变成「见过数据」的页、随后以提示态快照整库覆盖他端——
  // PR#141 对账路径实测回归面）
  carries(o) { return Object.keys(o || {}).some(k => !this.HINT_KEYS.includes(k)); },

  async boot() { // App.boot 尾部异步调用：镜像先行渲染（首屏不等网络），此处才与后端对账（外部 review P1-3）
    if (!location.protocol.startsWith('http')) return;
    try {
      const r = await fetch('/api/store').then(x => { if (x.ok === false) throw new Error('store read failed'); return x.json(); });
      if (!r || typeof r !== 'object' || typeof r.data !== 'object' || !r.data || Array.isArray(r.data)) { this.readFailed = true; return; }
      this.readFailed = false;
      this.mode = 'server'; this.rev = r.rev || 0;
      const data = r.data;
      if (!this.carries(data)) { // 服务端不承载用户数据键（空库 或 仅提示态键）：不置 sawData（见 carries 注释）
        if (Object.keys(this.snapshot()).length) { await this.flush(); return; } // 本地有镜像 → 首次迁移/提示态推送（提示态走对账路径，本地新写胜）
        this.apply(data); this.base = this.snapshot(); return; // 本地空：只收服务端提示键（关闭提醒等偏好跨端同步），不获推送资格
      }
      this.sawData = true; // 本页已知服务端承载用户数据（issue #42 空覆盖门的放行证据，dirty 重推分支同样置位）
      if (this.dirty) { // 后端失败期镜像较新：重推 pending 而非回退（P1-2：dirty 持久化后跨会话可达）
        if (this.carries(this.snapshot())) return this.flush(); // 本地有用户数据键 = 失败期写待保护，先重推不 apply（镜像较新不回滚）
        // 本地仅提示态/全空 = 无用户数据待保护：先合并服务端键再推。直接重推会以仅提示态快照整库覆盖他端（sawData 已置位，
        // flush 门不再拦）——PR#141 review 二轮 P1
        this._mergeServer(data, this.snapshot());
        return this.flush();
      }
      this.apply(data); this.base = this.snapshot();
    } catch (_) { this.readFailed = true; } // 后端不可用：留 local 模式；只在后续实际写入时置 dirty，不能回推只读旧镜像
  },

  /* 后端为准应用（键级合并，基线开跑前置修复）：后端有该键 = 该键最新写入在后端（覆盖本地）；后端快照缺键
     = 后端侧从未写过该键——**保留本地，随下次 flush 汇合**，绝不能 removeItem：多浏览器首次迁移窗口
     （各浏览器旧 localStorage 尚未汇合到主源）里全量覆盖会把后端没见过的键（收藏/配置）静默抹掉。
     删除语义靠值表达（收藏清空 = favs 空数组、重置 = cfg 空对象），键消失仅 baselineProg 一种且自愈
     （复活 → 续跑空表 → 再置 done）。
     重载判定（review#37 P1-2）：比对「本页内存基线」而非共享镜像——同浏览器多标签共享 localStorage，
     他页 set 即写共享镜像，本页镜像看起来已一致但 App 内存仍是旧态；只看镜像会跳过重载，他页改动
     永远不进本页内存（直到手刷）。镜像写入与内存基线任一有差即视为该键 stale。
     进度类键（基线续跑进度）单独变化时只落盘不重载内存——否则基线期间他页每 ~25 台被广播触发一次
     整表重渲，打断滚动/阅读（AIbot P3-3）；其余键变化才走 App.applyServerStore 内存重载 */
  apply(data) {
    if (!this.mem) this.mem = this.snapshot(); // init 未走的直调 apply：懒初始化（此时镜像即内存基线）
    if (this.carries(data)) this.sawData = true; // 拉到承载用户数据键的服务端数据即「见过」（pull 链同置，issue #42 门放行证据；仅提示态键不算，见 carries）
    let changed = false;
    const diff = [];
    for (const k of this.KEYS) {
      const v = data[k];
      if (v == null) continue; // 后端缺键 = 未见过的本地数据，保留待汇合（见上）
      const lsDiff = localStorage.getItem(k) !== v;
      const memDiff = this.mem[k] !== v;
      if (lsDiff) { localStorage.setItem(k, v); changed = true; }
      if (memDiff) this.mem[k] = v;
      if (lsDiff || memDiff) diff.push(k);
    }
    if (diff.some(k => k !== 'radio.baselineProg')) App.applyServerStore();
    return changed;
  },

  /* 对账合并（pull / _reconcileHint / boot 的 dirty 分支共用）：服务端用户数据键以后端为准汇入镜像（apply → sawData 置位、App 内存
     重载），但本地「未确认上行的新写」不参与 apply——以 base（本页最近服务端对齐基线；无则取 snap）做三路判据：
     ① 提示态键：本地有值即保留待推（沿用本机提示时序/偏好本地胜出的既有口径）；
     ② 当前值 != base = 未确认新写（GET 等待期间新写、广播到达前他页已写共享镜像而本页尚未收到广播、本页 POST 在飞时
       收到广播；共享 LS 下本页也能看到他页待推写）。被排除键不参与 apply，但 base 以服务端当前值为准：同值即收敛，
       否则本地仍 != base，由 pull 合并后重排 debounce 上行（GET 期间改回与旧 base 相同也一样）。GET 前 snap 覆盖
       「请求发出后本地值发生变化」的窗口，base 覆盖请求发出前已存在的共享镜像新写。
     修改前只护 GET 等待窗口，base 让「他页 POST 快照→广播到达」的共享镜像新写也不再被旧响应覆盖（#145 review P2）。
     双改冲突由仍待上行的本地写胜出（随后 flush = 显式 LWW），合并快照 = 服务端其余键 + 本地未确认新写。 */
  _mergeServer(data, snap) {
    const merged = Object.assign({}, data), now = this.snapshot();
    const base = this.base || snap, next = {};
    for (const k of this.KEYS) {
      const mine = now[k], theirs = data[k], known = base[k];
      const localNew = mine !== known, hint = mine != null && this.HINT_KEYS.includes(k);
      if (mine !== snap[k] || hint || (localNew && theirs !== mine)) { // 本地新写不参与 apply
        delete merged[k];
        next[k] = theirs; // 服务端当前值入基线：同值即收敛；否则本地仍 != base，后续补推（含改回旧 base 值）
      } else next[k] = theirs != null ? theirs : known; // 本地无未确认写：后端值入基线；缺键保留本地
    }
    this.apply(merged);
    this.base = next;
  },

  _localPending() { // 当前镜像相对 base 是否仍有未确认上行的新写（共享 LS 下也包含他页待推写）
    if (!this.base) return false;
    const now = this.snapshot();
    return this.KEYS.some(k => now[k] !== this.base[k]);
  },

  async flush(keepalive) { // 推镜像全量。序列化时点在 flush 执行时读当前内存（规则①：非 debounce 触发时的旧快照，
    clearTimeout(this.pend); // 他页重拉后本页 pending flush 的是新内存，不压他页改动）
    if (this.mode !== 'server') return;
    // 空覆盖门（issue #42 A）：空库态开局的页（从未见过承载用户数据键的服务端数据——跨实例无 BC 通道，unload/visibility 触发的
    // flush 是它唯一的推送点）以全空快照 POST 会整库覆盖他端写入。这不是 last-write-wins（LWW 建立在双方都有数据上）
    // 而是 wipe；合法删除语义靠值表达（收藏清空 = favs '[]'、重置 = cfg '{}'），全空快照不承载任何合法状态
    // （App 侧无任何「删 radio.* 键」路径）。快照仅含提示态键 HINT_KEYS 的与此同罪：服务端 409 门只拦字面全空。
    const snap = this.snapshot(), keys = Object.keys(snap);
    if (!this.sawData && !this.carries(snap)) { // 快照不承载任何用户数据键（全空 或 仅提示态键）
      if (!keys.length) { // 全空：改走 pull 对账先行、不上推；dirty 态静默返回（pull 的 dirty 分支会回调 flush 成环）
        // ⚠ 该 pull 是 fire-and-forget：unload/切后台窗口内浏览器可能取消在途 fetch——「拉回他页数据」是 best-effort
        // 而非可靠保证（review#43 P2）；防 wipe 是硬保证（POST 已拦下），对账兜底靠下次 boot 重拉收敛
        if (!this.dirty) this.pull();
        return;
      }
      // 仅提示态键（无论写者是后台自动任务还是用户点「稍后」/面板关闭——「写过提示键」不是「见过服务端数据」的证据，
      // PR#141 review P1）：不得直接 POST，改为先对账合并再推——服务端承载用户数据键则 apply 合并后 POST 合并快照（安全 LWW），
      // 空或仅提示态则直接 POST（无可覆盖）；GET 失败不盲推、不置 dirty（置 dirty 会走 boot「dirty 先重推后对账」分支，以陈旧
      // 快照覆盖服务端），提示键留镜像、下次 boot/flush 自然重试。hint-only + dirty 态同样走此路径重推（PR#141 review P2）
      return this._serial(ka => this._reconcileHint(snap, ka), keepalive);
    }
    return this._serial(ka => this._postSnapshot(ka), keepalive);
  },

  async _serial(fn, keepalive) { // flush 的单飞壳：keepalive 直发 / 普通走 inflight 串行 + 尾随重推
    // keepalive（unload/切后台）直发，不进单飞状态机：页将亡，排队等价确定丢写；并行旧 POST 至多造成
    // 一次暂时覆盖（优于静默丢改动）。组合边界（review#37 增量/#43 P2 / #145 二轮）：旧普通 POST、
    // keepalive 快照、尾随重推完成顺序不定；旧成功只把 base 设为旧快照，当前值仍 != base → debounce 补推最新值（[16] 乱序矩阵）
    if (keepalive) return fn(true);
    // 单飞串行 + 尾随重推（review#37 P1-4）：flush 无并发护栏时，乱序响应会让「旧快照的迟到成功」清掉新
    // 改动的 dirty 资格——flush A（旧快照）在飞 → 本地再改 → flush B 失败置 dirty → A 迟到成功把 dirty 清掉，
    // 本地较新却失去重推资格，下次启动被后端旧值回滚。改为一飞一队：在飞期间新 flush 只挂尾随标记，
    // 当前 POST 终态落定后自动补发（补发重读当前内存，规则①语义保持），乱序窗口结构性消除。
    if (this.inflight) { this.trailing = true; return; }
    this.inflight = true;
    try {
      await fn(false);
    } finally {
      this.inflight = false;
      if (this.trailing) { this.trailing = false; this.flush(); }
    }
  },

  async _reconcileHint(snap, keepalive) { // 仅提示态快照的首推：先对账合并服务端已有键再推（防 wipe 优先于提示键及时上行）
    try {
      const r = await fetch('/api/store', { keepalive: !!keepalive }).then(x => x.json());
      if (!r || typeof r.data !== 'object' || !r.data || Array.isArray(r.data)) throw new Error('store read failed');
      this.rev = r.rev || this.rev;
      if (this.carries(r.data)) this._mergeServer(r.data, snap); // 服务端承载用户数据键：合并后推（本地提示键 + 等待期间的本地改键不参与 apply）
      // 服务端空 或 仅提示态键：无可覆盖，本地提示键是新写（本地胜、不对账），直接 POST
    } catch (_) { return; } // 对账失败：不盲推（防 wipe 优先），提示键留镜像待下次 boot/flush 重试
    return this._postSnapshot(keepalive);
  },

  async _postSnapshot(keepalive) { // 单次 POST（flush 的受护栏主体；快照在此刻现读——补发读最新内存）
    const sent = this.snapshot(), body = JSON.stringify({ data: sent });
    try {
      const r = await fetch('/api/store', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: !!keepalive }).then(x => x.json());
      if (r && r.ok) {
        this.dirty = false; this.rev = r.rev; this.base = sent; // 后端此刻 = sent；在飞期间的新写仍相对 base 未确认
        if (this._localPending()) this.schedule(); // 响应在飞期间又有新写/共享镜像被改：保持待上行资格并重排 debounce
        else { clearTimeout(this.pend); this.pend = 0; }
        if (this.bc) this.bc.postMessage('store');
      }
      else if (r && r.code === 'empty-overwrite') { // 服务端空覆盖防呆 409（issue #42 B）：服务端「当前库非空」
        this.dirty = false; // = 本页快照陈旧/本页是该页不该推的状态——不是失败期写，不清 dirty 会陷入
        this.base = sent; // 409 = 被拒的空快照：基线退回 sent，在飞期间的新写仍算未确认（pull 后保留并重排上行）；否则 pull 会再次确认本地空写
        this.pull();        // 「boot dirty→flush→409→dirty」永久重试死锁（review#37 增量 P2：race/旧客户端
      }                     // 仍可能收到 409）；改走 pull 对账收敛（服务端为准），rev 由 GET 响应随行
      else this.dirty = true; // 写失败（含超限被拒）：置 dirty 保镜像，下次 boot/pull 先重推（AIbot P2-3：超限拒绝必须让客户端知道，静默丢键会把镜像也一起抹掉）
    } catch (_) { this.dirty = true; }
  },

  async pull() { // 多标签重拉（收到他页 'store' 广播）：脏页先重推；不确认上行的本地新写经 base 三路合并保留并重排 debounce（issue #145）
    if (this.mode !== 'server') return;
    clearTimeout(this.pend);
    if (this.dirty) return this.flush();
    try {
      const snap = this.snapshot(); // GET 前快照：等待窗口内新写不参与 apply；base 另行覆盖广播到达前已存在的未确认新写
      const r = await fetch('/api/store').then(x => x.json());
      if (r && typeof r.data === 'object' && r.data) {
        this.rev = r.rev || this.rev;
        this._mergeServer(r.data, snap);
      }
    } catch (_) {}
    if (this._localPending()) this.schedule(); // GET 成功/失败都别丢未确认新写：由「作废」改「延后上行」（规则②）
    else { clearTimeout(this.pend); this.pend = 0; }
  },
};
