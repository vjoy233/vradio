// 本地 meta 同批绑定及异步换代：只用内存 fixture，不联网。
const assert = require('assert'), crypto = require('crypto');
const { App, discoverySha256 } = require('../app');
global.location = {protocol:'http:', hostname:'192.168.1.42'}; // LAN HTTP：不可依赖 secure context
// 故意无 crypto.subtle；Node 14 不依赖 crypto.webcrypto。
global.crypto = undefined;
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const radio = 'X,#genre#\r\nA,http://a/1\r\n';
const raw = JSON.stringify({v:1,stations:{'http://a/1':{sources:[{url:'http://a/1',upstream:'gao'}]}}});
let manifest = JSON.stringify({files:[{path:'radio.txt',sha256:hash(radio)},{path:'radio-meta.json',sha256:hash(raw)}]});
global.fetch = async p => ({ok:true,text:async () => p.startsWith('sync-manifest') ? manifest : raw});
(async () => {
  for (const text of ['', 'abc', '中文😀', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(100000)]) assert.strictEqual(discoverySha256(text), hash(text));
  assert.ok(await App.loadMeta(radio));
  assert.strictEqual(await App.loadMeta(radio + 'changed'), null);
  manifest = JSON.stringify({files:[{path:'radio.txt',sha256:hash(radio)},{path:'radio-meta.json',sha256:hash('old')}]});
  assert.strictEqual(await App.loadMeta(radio), null);
  // 新装配立即清除旧缓存，正在请求的旧 meta 不能越世代提交。
  const orig = {loadMeta:App.loadMeta,renderDiscovery:App.renderDiscovery,applyCfg:App.applyCfg,rebind:App.rebind,render:App.render,showLast:App.showLast};
  let resolve; App.loadMeta = () => new Promise(r => { resolve = r; });
  App.renderDiscovery = () => {}; App.applyCfg = () => {}; App.rebind = () => {}; App.render = () => {}; App.showLast = () => {};
  const els = {discovery:{hidden:true},discBody:{innerHTML:''},discClose:{focus(){}}};
  global.document = {activeElement:null,getElementById:id => els[id]}; global.Player = {station:null};
  App.metaMain = radio; App.metaCache = null; App.state.stations = [];
  const pending = App.openDiscovery();
  App.applySources([], []);
  assert.strictEqual(App.metaCache, null); assert.strictEqual(App.metaMain, null);
  resolve({v:1,stations:{old:{}}}); await pending;
  assert.strictEqual(App.metaCache, null);
  Object.assign(App, orig);
  // 真实发现页文案：30 天只约束最近观察时间，质量评级使用累计样本。
  global.Player = {station:null, connecting:false}; global.FEATURES = {sourceExplain:false};
  global.QualityStore = {summary: () => ({stability:'good', directCount:1, lastObservedAt:Date.now()})};
  global.qExplain = () => ({level:'good'});
  App.state.stations = [{c:'分类', n:'测试', u:['https://example.com/']}];
  App.cfg = {hideC:{}}; App.recents = []; App.revives = new Map();
  App.renderDiscovery();
  assert(els.discBody.innerHTML.includes('最近 30 天有观察，累计质量评级良好且有直流源'));
  assert(!els.discBody.innerHTML.includes('近 30 天稳定性 good'));
  console.log('发现 meta 同批绑定、混态及异步换代通过');
})().catch(e => { console.error(e); process.exitCode = 1; });
