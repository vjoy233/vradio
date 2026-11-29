// C3 No-Go：开发覆盖不能开启加载、渲染或个人电台写入；本地发现及其他开关不受影响。
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const { sandbox, FakeLS } = require('./harness/fake-browser');
const root = path.join(__dirname, '..');
const features = fs.readFileSync(path.join(root, 'features.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const boot = app.match(/\nApp\.boot\(\);\s*$/) || app.match(/\nif \(typeof document !== 'undefined'\) App\.boot\(\);[\s\S]*$/);
assert(boot, 'app boot boundary');
(async () => {
  for (const override of ['1', '0', null]) {
    const ls = new FakeLS({'feat.discoverySidecar': override, 'feat.discovery': '1', 'feat.metadataV2': '0'});
    let loads = 0, fetches = 0, renders = 0, confirms = 0;
    const sb = sandbox({ls, globals: {DiscoverySidecar: {loadSnapshot: async () => { loads++; return [{name:'候选',url:'https://example.com/live'}]; }},
      fetch: async () => { fetches++; throw Error('unexpected fetch'); }, confirm: () => { confirms++; return true; }}});
    sb.document.getElementById('discClose').focus = () => {};
    vm.createContext(sb);
    vm.runInContext(features, sb);
    assert.strictEqual(sb.FEATURES.discoverySidecar, undefined);
    assert.strictEqual(sb.FEATURES.discovery, true);
    assert.strictEqual(sb.FEATURES.metadataV2, false);
    // 运行时对象也不能代替可信发布门。
    sb.FEATURES.discoverySidecar = true;
    vm.runInContext(app.slice(0, boot.index) + '\nthis.App = App;', sb);
    sb.App.metaCache = {}; sb.App.renderDiscovery = () => { renders++; };
    sb.App.discoverySidecar = [{name:'候选',url:'https://example.com/live'}];
    const body = sb.document.getElementById('discBody');
    body.insertAdjacentHTML = () => { throw Error('sidecar rendered'); };
    await sb.App.openDiscovery();
    sb.App.discoverySidecar = null;
    await sb.App.openDiscovery();
    sb.App.discoverySidecar = [{name:'候选',url:'https://example.com/live'}];
    sb.App.renderDiscoverySidecar();
    await sb.App.addDiscoveryStation(sb.App.discoverySidecar[0]);
    assert.strictEqual(renders, 2, '本地发现仍渲染');
    assert.strictEqual(loads, 0, '不加载 sidecar');
    assert.strictEqual(fetches, 0, '不发起网络或个人电台写入');
    assert.strictEqual(confirms, 0, '不提供加入操作');
  }
  const blocked = sandbox({ls:{getItem(){throw Error('disabled');}}});
  vm.createContext(blocked); vm.runInContext(features, blocked);
  assert.strictEqual(blocked.FEATURES.discoverySidecar, undefined);
  assert.strictEqual(blocked.FEATURES.discovery, true);
  console.log('discovery-release-gate: No-Go tests passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
