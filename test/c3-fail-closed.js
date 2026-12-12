'use strict';
// 即使开发开关打开、内存存在候选，未建立可信发布链时也不请求、不展示、不加入。
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const features = fs.readFileSync(path.join(__dirname, '..', 'features.js'), 'utf8');
assert(!index.includes('discovery-sidecar.js'), '硬关闭状态下不得加载 sidecar 脚本');
assert(/discoverySidecar:\s*false/.test(features), 'discoverySidecar 发布默认必须关闭');
assert(!source.includes('rows === null'), 'loadSnapshot 恒数组，不得保留不可达空值分支');
const end = source.match(/\nif \(typeof document !== 'undefined'\) App\.boot\(\);[\s\S]*$/);
assert(end);
const elements = {discovery:{hidden:true},discBody:{innerHTML:''},discClose:{focus(){}},status:{textContent:''}};
let fetches = 0, renders = 0;
const sandbox = {console, setTimeout, clearTimeout, document:{activeElement:null,getElementById:id=>elements[id]}, FEATURES:{discoverySidecar:true}, DiscoverySidecar:{loadSnapshot:async()=>{fetches++; return [{name:'x',url:'https://example.com'}];}}, fetch:()=>{fetches++;}, window:{}};
sandbox.window.DiscoverySidecar = sandbox.DiscoverySidecar;
vm.createContext(sandbox);
vm.runInContext(source.slice(0,end.index)+'\nthis.App=App;',sandbox);
sandbox.App.metaCache = {};
sandbox.App.discoverySidecar = [{name:'x',url:'https://example.com'}];
sandbox.App.renderDiscovery = () => {};
sandbox.App.renderDiscoverySidecar = () => { renders++; };
sandbox.App.openDiscovery().then(()=>{
  assert.strictEqual(fetches,0); assert.strictEqual(renders,0);
  console.log('c3 fail-closed: no script/feature fetch, enabled flag and cached candidates cannot bypass release gate');
}).catch(e=>{console.error(e); process.exitCode=1;});
